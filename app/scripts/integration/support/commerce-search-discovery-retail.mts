import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';

import { Duration, Effect, Option, Redacted, Schema } from 'effect';
import { Cookies, HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import {
  StorefrontAuthenticationProblemSchema,
  StorefrontForbiddenProblemSchema,
  StorefrontTimeoutProblemSchema,
  StorefrontUnavailableProblemSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { StorefrontProductSearchRequest } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { StorefrontProductSearchResultsSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  discoveryDualSku,
  discoveryEnglish,
  discoveryLimitCorpus,
  discoveryExpectedFacts,
  discoveryOfferedSorts,
  discoveryUnavailableLink,
  discoveryPrivateFacts,
} from './commerce-search-discovery-expected.mts';
import type { DiscoveryMetricClient } from './commerce-search-discovery-guest.mts';
import { servingRevision, verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import type { Phase } from './commerce-search-discovery-metric-expectations.mts';
import { opaqueCursor } from './commerce-search-discovery-policy-exchange.mts';
import {
  verifyDiscoveryRetailQuestions,
  verifyDiscoveryRetailQuestionsRevoked,
} from './commerce-search-discovery-retail-questions.mts';

const normalize = (value: string) => value.normalize('NFC').toLowerCase();

interface Storefront {
  readonly bearer: Redacted.Redacted;
  readonly correlations?: Set<string>;
  readonly d24BaseUrl: string;
  readonly failureSummary?: ((correlation: string) => Effect.Effect<string>) | undefined;
}

interface GuardedStorefront extends Storefront {
  readonly privateHeaders: readonly string[];
  readonly privateValues?: readonly string[];
  readonly reflectsCursor?: (normalized: string) => boolean;
  readonly searchTranscript?: Effect.Effect<string>;
}

interface Retail {
  readonly authBindingId: string;
  readonly bindingId: string;
  readonly email: string;
  readonly partyId: string;
  readonly password: Redacted.Redacted;
  readonly principalId: string;
  readonly profileId: string;
  readonly revokeAccess: Effect.Effect<void, Error>;
  readonly trustedOrigin: string;
}

interface RetailSessionInput extends Storefront {
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly cccBaseUrl: string;
  readonly deniedProductId: string;
  readonly deniedVariantId: string;
  readonly dualVariantId: string;
  readonly limitProductIds: readonly string[];
  readonly marketId: string;
  readonly projectionRevision: string;
  readonly retail: Retail;
  readonly searchTranscript: Effect.Effect<string>;
}
interface RetailInput extends RetailSessionInput {
  readonly verifyDisclosure: Effect.Effect<void, Error>;
}

const RetailProofSchema = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRetailProof'));
export type DiscoveryRetailProof = typeof RetailProofSchema.Type;
const verified = new WeakMap<
  object,
  Pick<RetailInput, 'limitProductIds' | 'marketId' | 'projectionRevision'> & {
    catalog: WeakRef<RetailInput['catalog']>;
    readonly profileId: string;
  }
>();

export const isDiscoveryRetailProof = (
  proof: typeof Schema.Unknown.Type,
  catalog: RetailInput['catalog'],
  projectionRevision: string,
) => {
  if (!Schema.is(RetailProofSchema)(proof)) {
    return false;
  }
  const binding = verified.get(proof);
  return (
    binding !== undefined && binding.catalog.deref() === catalog && binding.projectionRevision === projectionRevision
  );
};

export const isDiscoverySubjectProof = (
  proof: typeof Schema.Unknown.Type,
  catalog: RetailInput['catalog'],
  revision: string,
  limitProductIds: readonly string[],
  marketId: string,
  profileId: string,
): boolean => {
  const receipt = Schema.is(RetailProofSchema)(proof) ? verified.get(proof) : undefined;
  return (
    receipt !== undefined &&
    receipt.catalog.deref() === catalog &&
    receipt.projectionRevision === revision &&
    receipt.marketId === marketId &&
    receipt.profileId === profileId &&
    isDeepStrictEqual(receipt.limitProductIds, limitProductIds)
  );
};

interface Selection {
  readonly marketId: string;
  readonly retail: Omit<Retail, 'revokeAccess'>;
  readonly session?: Redacted.Redacted;
}

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const questions = ['title', 'exactSku'] as const;
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const created = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.Literal('SESSION_CREATED') })),
);
const refusal = Schema.Union([
  StorefrontAuthenticationProblemSchema,
  StorefrontForbiddenProblemSchema,
  StorefrontTimeoutProblemSchema,
  StorefrontUnavailableProblemSchema,
]);
const decodeProblem = Schema.decodeUnknownOption(Schema.fromJsonString(refusal), {
  onExcessProperty: 'error',
});

// A raw HTTP failure can include both the request body and the session header, even in a client exception span.
const transportFailure = () => new Error('Discovery: transport failure');
const post = (url: string, headers: Readonly<Record<string, string>>, payload: Schema.JsonObject) =>
  HttpBody.json(payload).pipe(
    Effect.flatMap((body) => HttpClient.post(url, { body, headers })),
    Effect.withTracerEnabled(false),
    Effect.mapError(transportFailure),
  );

const signIn = Effect.fnUntraced(function* signIn({ cccBaseUrl, retail }: RetailSessionInput) {
  const response = yield* post(
    `${cccBaseUrl}/api/portal-auth/sign-in/email`,
    { origin: retail.trustedOrigin },
    { email: retail.email, password: Redacted.value(retail.password) },
  );
  const body = yield* response.text.pipe(Effect.mapError(transportFailure));
  const [cookie, duplicate] = Object.values(response.cookies.cookies).filter(({ name }) =>
    /^(?:__Secure-)?commerce-portal\.session_token$/u.test(name),
  );
  if (
    response.status !== 200 ||
    Option.isNone(created(body)) ||
    cookie === undefined ||
    cookie.valueEncoded === '' ||
    duplicate !== undefined
  ) {
    return yield* Effect.fail(new Error('Discovery: Portal did not issue one customer session'));
  }
  return Redacted.make(Cookies.toCookieHeader(Cookies.fromIterable([cookie])));
});

const reflectsPrivateData = (
  { privateHeaders, privateValues = [], reflectsCursor }: GuardedStorefront,
  body: string,
  fields: readonly string[],
) =>
  (reflectsCursor !== undefined && (reflectsCursor(body) || fields.some(reflectsCursor))) ||
  privateValues.map(normalize).some((value) => body.includes(value) || fields.some((field) => field.includes(value))) ||
  privateHeaders.some((value) => fields.some((field) => field.includes(value)));

type MetricQuestion = Pick<StorefrontProductSearchRequest, 'facets' | 'filters' | 'limit' | 'sort' | 'stock'>;

const ask = Effect.fnUntraced(function* ask(
  storefront: GuardedStorefront,
  question: Parameters<typeof verifyDiscoveryListing>[1] | 'subject',
  selection?: Selection,
  page?: MetricQuestion & { readonly cursor?: string },
  metric?: MetricQuestion,
) {
  const correlation = randomUUID();
  storefront.correlations?.add(correlation);
  const session = selection?.session;
  const headers = {
    authorization: `Bearer ${Redacted.value(storefront.bearer)}`,
    'ontos-channel': 'B2C',
    'x-correlation-id': correlation,
  };
  const query =
    question === 'subject'
      ? { locale: facts.intent.languageTag, query: discoveryLimitCorpus.query, sort: 'TITLE_ASC', ...page }
      : { locale: facts.intent.languageTag, query: facts[question].query };
  const retail =
    selection === undefined ? undefined : { marketId: selection.marketId, retailProfileId: selection.retail.profileId };
  const payload = retail === undefined ? query : { ...query, retail };
  const response = yield* post(
    `${storefront.d24BaseUrl}/storefront/v1/product-searches`,
    session === undefined ? headers : { ...headers, 'ontos-customer-session': Redacted.value(session) },
    metric === undefined || retail === undefined
      ? payload
      : { ...query, ...metric, retail: { ...retail, pricing: 'one_unit' } },
  );
  const { headers: received, status } = response;
  const body = yield* response.text.pipe(Effect.mapError(transportFailure));
  // Search always generates its own correlation, including on refusal.
  const correlationId = received['x-correlation-id'];
  if (
    !isCorrelation(correlationId) ||
    correlationId.toLowerCase() === correlation ||
    storefront.correlations?.has(correlationId.toLowerCase()) === true ||
    received['cache-control'] !== 'no-store' ||
    received['set-cookie'] !== undefined
  ) {
    return yield* Effect.fail(new Error(`D24 ${question}: invalid response headers`));
  }
  storefront.correlations?.add(correlationId.toLowerCase());
  const privateValues = [Redacted.value(storefront.bearer)];
  const fields = Object.entries(received).flat().map(normalize);
  const normalizedBody = normalize(body);
  if (selection !== undefined) {
    const { authBindingId, bindingId, email, partyId, principalId, profileId } = selection.retail;
    privateValues.push(
      authBindingId,
      bindingId,
      email,
      partyId,
      principalId,
      profileId,
      Redacted.value(selection.retail.password),
    );
  }
  if (session !== undefined) {
    const cookie = Redacted.value(session);
    privateValues.push(cookie.slice(cookie.indexOf('=') + 1));
  }
  if (
    reflectsPrivateData(storefront, normalizedBody, fields) ||
    privateValues
      .map(normalize)
      .some((value) => normalizedBody.includes(value) || fields.some((field) => field.includes(value)))
  ) {
    return yield* Effect.fail(new Error(`D24 ${question}: private data in public response`));
  }
  return { body, correlationId, headers: received, status };
});

type Answer = Effect.Success<ReturnType<typeof ask>>;
const verifyRefusal = (
  { body, correlationId, headers, status }: Answer,
  expected: 401 | 403 | 503,
  unavailable: 'SEARCH_UNAVAILABLE' | 'PRODUCT_DATA_UNAVAILABLE' | 'CUSTOMER_DATA_UNAVAILABLE' = 'SEARCH_UNAVAILABLE',
) => {
  const code = ({ 401: 'CUSTOMER_SESSION_REQUIRED', 403: 'PROFILE_ACCESS_DENIED', 503: unavailable } as const)[
    expected
  ];
  const entry = storefrontProblemCatalogue[code];
  const words = code.toLowerCase().split('_');
  const problem = Option.getOrUndefined(decodeProblem(body));
  if (
    status !== expected ||
    headers['content-type']?.split(';')[0] !== 'application/problem+json' ||
    headers['www-authenticate'] !== (expected === 401 ? 'OntosCustomerSession' : undefined) ||
    problem?.code !== code ||
    problem.status !== expected ||
    problem.correlationId !== correlationId ||
    problem.messageKey !== entry.messageKey ||
    problem.detail !== entry.csCZ ||
    problem.title !== words.join(' ') ||
    problem.type !== `https://ontos.dev/problems/commerce-storefront/${words.join('-')}`
  ) {
    return Effect.fail(new Error(`D24: expected ${expected} ${code}`));
  }
  return Effect.void;
};

export const verifyDiscoveryUnavailable = Effect.fnUntraced(function* verifyDiscoveryUnavailable(
  client: Storefront,
  catalog: RetailInput['catalog'],
  storefront: { readonly principalId: string; readonly secret: Redacted.Redacted },
) {
  const answer = yield* ask({ ...client, privateHeaders: [] }, 'title');
  yield* verifyRefusal(answer, 503);
  const fields = [...Object.keys(answer.headers), ...Object.values(answer.headers)];
  const privateValues = [
    Redacted.value(client.bearer),
    storefront.principalId,
    Redacted.value(storefront.secret),
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    ...Object.values(discoveryPrivateFacts),
    facts.intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    facts.intent.permittedTitle,
    facts.intent.permittedSku,
  ];
  if (privateValues.some((value) => fields.some((field) => field.toLowerCase().includes(value.toLowerCase())))) {
    return yield* Effect.fail(new Error('D24 Guest: private data in unavailable headers'));
  }
  return yield* Effect.void;
});

// Keep the first specific refusal as well as any later, more general failure. Never emit
// the correlation, an unrecognized stage, or any other text from the owner process.
const searchStages = (transcript: string, correlationId: string) => {
  // Mirror the closed stage vocabulary in commerce-search/services/guest-admission, not owner messages.
  const known = new Set([
    'RetailInventoryUnavailable',
    'RetailInventoryRecheckFailed',
    'RetailDisclosureInputInvalid',
    'RetailDisclosureScopeMismatch',
    'RetailProofExpired',
    'RetailDisclosureAnswerInvalid',
    'RetailDisclosureEvidenceMismatch',
    'RetailDisclosureIncomplete',
    'RetailDisclosureNotCurrent',
    'RetailPricingInputInvalid',
    'RetailPricingPrerequisiteFailed',
    'RetailPricingAnswerInvalid',
    'RetailPricingOwnerUnavailable',
    'RetailPricingMismatch',
    'RetailPricingNotCurrent',
    'RetailLanguageInvalid',
    'RetailOwnerUnavailable',
    'RetailContextInvalid',
    'RetailScopeMismatch',
    'RetailNotCurrent',
    'GuestUnavailable',
    'GuestScopeMismatch',
    'GuestNotCurrent',
    'GuestBoundaryExpired',
    'InventoryChangedEpoch',
    'InventoryInvalidChain',
    'InventoryOwnerUnavailable',
    'InventoryPageBudget',
    'DisclosureInputInvalid',
    'DisclosureContextMismatch',
    'DisclosureInclusionInvalid',
    'TitleIdentityMismatch',
    'TitleLocalizationMismatch',
    'InventoryFenceMismatch',
    'QueryRuntimeAbsent',
    'QueryInvalid',
    'QueryProjectionUnavailable',
    'QueryHitMismatch',
    'SliceMissing',
    'LaneNotServing',
    'LaneExpired',
    'CoverageStale',
    'CatalogStale',
    'CoreUnavailable',
    'CorePageDatabase',
    'CorePageDecode',
    'CorePageUnavailable',
    'CorePageLexical',
    'ListingOutcomeUnavailable',
    'PagePricingUnavailable',
    'WithdrawalCompleteInput',
    'WithdrawalProofChanged',
    'CursorRestart',
    'FastLaneMoved',
    'FastAdmissionMoved',
    'FastUndecided',
    'TransactionUnavailable',
    'ReleaseWindowClosed',
  ]);
  for (const call of [
    'RetailAdmission',
    'RetailDisclosure',
    'RetailPricing',
    'Guest',
    'Inventory',
    'Disclosure',
    'Title',
    'InventoryFence',
  ]) {
    for (const reason of [
      'DelegationUnavailable',
      'ProviderUnreachable',
      'InvalidRequest',
      'InvalidAnswer',
      'MissingRequirement',
      'CompositionMismatch',
      'CallerNotAdmitted',
      'CallBudget',
      'Forbidden',
      'NotFound',
      'Rejected',
      'Unavailable',
    ]) {
      known.add(`${call}${reason}`);
    }
  }
  const marker = `storefront-read-failure ${correlationId} `;
  const stages = new Set<string>();
  for (const line of stripVTControlCharacters(transcript).split('\n')) {
    const index = line.indexOf(marker);
    if (index !== -1) {
      const stage = line.slice(index + marker.length).trim();
      // A logger envelope or interleaved stderr can follow the tag. Never copy the suffix.
      const token = /^[A-Za-z]+(?=$|[\s",}])/u.exec(stage)?.[0];
      if (token !== undefined && known.has(token)) {
        stages.add(token === stage ? token : `${token} (trailing data)`);
      } else {
        stages.add('other');
      }
    }
  }
  return stages.size === 0 ? 'not observed' : [...stages].join(', ');
};

const listingFailure = Effect.fnUntraced(function* listingFailure(
  storefront: Pick<GuardedStorefront, 'failureSummary' | 'searchTranscript'>,
  label: string,
  duration: Duration.Duration,
  { body, correlationId, headers, status }: Answer,
) {
  const problem = Option.getOrUndefined(decodeProblem(body));
  // Only the contract's literal codes may leave the fixture, never owner text or header values.
  const cause =
    headers['content-type']?.split(';')[0] === 'application/problem+json' &&
    problem?.status === status &&
    problem.correlationId === correlationId
      ? problem.code
      : 'UNRECOGNIZED_RESPONSE';
  const elapsed = Math.round(Duration.toMillis(duration));
  const diagnostic =
    cause === 'SEARCH_UNAVAILABLE' && storefront.searchTranscript !== undefined
      ? `, ${elapsed}ms, Search stages: ${searchStages(yield* storefront.searchTranscript, correlationId)}`
      : '';
  const stages =
    storefront.failureSummary !== undefined && cause !== 'UNRECOGNIZED_RESPONSE'
      ? `, ${yield* storefront.failureSummary(correlationId)}`
      : '';
  const delay = headers['retry-after'] === undefined ? 'absent' : 'present';
  return yield* Effect.fail(
    new Error(
      `D24 ${label}: expected a JSON listing, HTTP ${status} (${cause}, Retry-After ${delay}${diagnostic}${stages})`,
    ),
  );
});

const listing = Effect.fnUntraced(function* listing(
  storefront: GuardedStorefront,
  question: Parameters<typeof verifyDiscoveryListing>[1],
  selection?: Selection,
) {
  const [duration, answer] = yield* Effect.timed(ask(storefront, question, selection));
  const { body, correlationId, headers, status } = answer;
  if (status !== 200 || headers['content-type']?.split(';')[0] !== 'application/json') {
    const audience = selection === undefined ? 'Guest' : 'Retail';
    return yield* listingFailure(storefront, `${audience} ${question}`, duration, answer);
  }
  return { body, correlationId, status };
});

export const readDiscoveryGuest = Effect.fn('Discovery.readGuest')(function* readGuest(
  storefront: Storefront | GuardedStorefront,
) {
  const guest = 'privateHeaders' in storefront ? storefront : { ...storefront, privateHeaders: [] };
  return { exactSku: yield* listing(guest, 'exactSku'), title: yield* listing(guest, 'title') };
});

export const readDiscoveryPackage = (storefront: Storefront) =>
  listing({ ...storefront, privateHeaders: [] }, 'packageGtin');

const canonicalId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const decodeSubject = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), {
  onExcessProperty: 'error',
});
const subjectListing = Effect.fnUntraced(function* subjectListing(
  client: GuardedStorefront,
  limitProductIds: readonly string[],
  selection?: Selection,
  page?: { readonly cursor?: string; readonly limit: number },
) {
  const { body, headers, status } = yield* ask(client, 'subject', selection, page);
  const result = Option.getOrUndefined(decodeSubject(body));
  const first = page !== undefined && page.cursor === undefined;
  const next = result?.nextCursor;
  const order = selection === undefined ? [0, 2, 5, 1, 3, 4] : [0, 2, 5, 3, 4];
  const items = order.map((index) => ({
    link: discoveryUnavailableLink,
    matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
    name: discoveryLimitCorpus.products[index],
    productId: limitProductIds[index],
  }));
  const fields = Object.entries(headers).flat().map(normalize);
  const listingResult = {
    items,
    sort: 'TITLE_ASC',
    sorts: discoveryOfferedSorts,
    state: 'results',
    total: items.length,
  };
  let expected: typeof listingResult & { nextCursor?: string | undefined } = listingResult;
  if (page !== undefined) {
    expected = first
      ? { ...listingResult, items: items.slice(0, page.limit), nextCursor: next }
      : { ...listingResult, items: items.slice(page.limit) };
  }
  if (
    status !== 200 ||
    (first &&
      (next === undefined ||
        !opaqueCursor.test(next) ||
        client.privateHeaders.some((value) => normalize(next).includes(value)) ||
        fields.some((field) => field.includes(normalize(next))))) ||
    headers['content-type']?.split(';')[0] !== 'application/json' ||
    headers['www-authenticate'] !== undefined ||
    !isDeepStrictEqual(result, expected)
  ) {
    return yield* Effect.fail(new Error('D24 subject: invalid listing or disclosure'));
  }
  return next;
});

export const metricReader = (
  client: Omit<GuardedStorefront, 'bearer'> & DiscoveryMetricClient,
  selection: Selection,
) => {
  const request = (metric?: MetricQuestion, page?: MetricQuestion) =>
    client.bearer.pipe(Effect.flatMap((bearer) => ask({ ...client, bearer }, 'subject', selection, page, metric)));
  return {
    listing: Effect.fnUntraced(function* metricListing(query: MetricQuestion, phase: Phase) {
      // Time the listing itself, not a possible machine-token renewal. Only test dimensions leave the fixture.
      const bearer = yield* client.bearer;
      const [duration, answer] = yield* Effect.timed(
        ask({ ...client, bearer }, 'subject', selection, undefined, query),
      );
      const { body, headers, status } = answer;
      const result = Option.getOrUndefined(decodeSubject(body));
      const sort = query.sort === 'PRICE_ASC' || query.sort === 'PRICE_DESC' ? query.sort : 'TITLE_ASC';
      const label = `metrics ${phase} ${sort} capped=${query.filters?.price?.max !== undefined} stock=${query.stock !== undefined}`;
      yield* Effect.logInfo(`D24 ${label} HTTP ${status} client=${Math.round(Duration.toMillis(duration))}ms`);
      if (status !== 200 || headers['content-type']?.split(';')[0] !== 'application/json' || !result) {
        return yield* listingFailure(client, label, duration, answer);
      }
      // A 200 can still lose optional stock or prices. Join only governed, redacted owner timings, never the body.
      if (
        client.failureSummary !== undefined &&
        (Duration.toMillis(duration) >= 8000 || result.stock || result.pricing)
      ) {
        const summary = yield* client.failureSummary(answer.correlationId);
        yield* Effect.logInfo(
          `D24 ${label} stockOutage=${result.stock !== undefined} pricingOutage=${result.pricing !== undefined}; ${summary}`,
        );
      }
      return result;
    }),
    refused: (query: MetricQuestion, code: 'PRODUCT_DATA_UNAVAILABLE' | 'CUSTOMER_DATA_UNAVAILABLE') =>
      request(query).pipe(Effect.flatMap((answer) => verifyRefusal(answer, 503, code))),
    stockOnly: Effect.fnUntraced(function* stockOnly() {
      const [duration, answer] = yield* Effect.timed(request(undefined, { stock: { marketId: selection.marketId } }));
      const result = Option.getOrUndefined(decodeSubject(answer.body));
      if (answer.status !== 200 || answer.headers['content-type']?.split(';')[0] !== 'application/json' || !result) {
        return yield* listingFailure(client, 'stock only', duration, answer);
      }
      return result;
    }),
  };
};
export type DiscoveryMetricReader = ReturnType<typeof metricReader>;

const openRetail = Effect.fnUntraced(function* openRetail(input: RetailSessionInput) {
  const { catalog, marketId, projectionRevision, retail } = input;
  const limitProductIds = [...input.limitProductIds];
  if (!servingRevision(projectionRevision)) {
    return yield* Effect.fail(new Error('Discovery: invalid Retail serving revision'));
  }
  const lane = projectionRevision.slice(0, projectionRevision.indexOf(':'));
  const privateIds = new Set([
    lane,
    input.deniedProductId,
    input.deniedVariantId,
    input.dualVariantId,
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    marketId,
    retail.profileId,
    retail.principalId,
    retail.partyId,
    retail.bindingId,
    retail.authBindingId,
  ]);
  if (
    ![input.deniedProductId, input.deniedVariantId, input.dualVariantId].every(canonicalId) ||
    !canonicalId(retail.profileId) ||
    !canonicalId(marketId) ||
    limitProductIds.length !== discoveryLimitCorpus.products.length ||
    !limitProductIds.every(canonicalId) ||
    new Set(limitProductIds).size !== limitProductIds.length ||
    limitProductIds.some((id) => privateIds.has(id))
  ) {
    return yield* Effect.fail(new Error('Discovery: invalid subject identities'));
  }
  const privateHeaders = [
    ...privateIds,
    ...limitProductIds,
    ...discoveryLimitCorpus.products,
    discoveryDualSku,
    ...Object.values(discoveryPrivateFacts),
    facts.intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    retail.email,
    Redacted.value(retail.password),
    Redacted.value(input.bearer),
  ].map(normalize);
  const client = {
    bearer: input.bearer,
    correlations: new Set<string>(),
    d24BaseUrl: input.d24BaseUrl,
    failureSummary: input.failureSummary,
    privateHeaders,
    searchTranscript: input.searchTranscript,
  };
  for (const question of questions) {
    yield* verifyRefusal(yield* ask(client, question, { marketId, retail }), 401);
  }
  const signed = { marketId, retail, session: yield* signIn(input) };
  const cookie = Redacted.value(signed.session);
  const guarded = { ...client, privateHeaders: [...privateHeaders, normalize(cookie.slice(cookie.indexOf('=') + 1))] };
  return { guarded, limitProductIds, signed };
});

export const openDiscoveryMetrics = Effect.fnUntraced(function* openDiscoveryMetrics(
  input: Omit<RetailSessionInput, 'bearer'> & DiscoveryMetricClient,
) {
  const { guarded, limitProductIds, signed } = yield* openRetail({ ...input, bearer: yield* input.bearer });
  yield* subjectListing(guarded, limitProductIds, signed);
  return metricReader({ ...guarded, bearer: input.bearer }, signed);
});

/** Reuse the same Portal session after revocation: only the customer's access should have changed. */
export const runDiscoveryRetail = Effect.fn('Discovery.runRetail')(function* runRetail<A, E, R>(
  input: RetailInput,
  activate: Effect.Effect<A, E, R>,
) {
  const { catalog, marketId, projectionRevision, retail } = input;
  const { guarded, limitProductIds, signed } = yield* openRetail(input);
  yield* subjectListing(guarded, limitProductIds);
  for (const question of questions) {
    const answer = yield* listing(guarded, question, signed);
    yield* verifyDiscoveryListing(catalog, question, answer.body);
  }
  yield* subjectListing(guarded, limitProductIds, signed);
  yield* verifyDiscoveryRetailQuestions(guarded, signed, limitProductIds);
  yield* input.verifyDisclosure;
  const activation = yield* activate;
  yield* subjectListing(guarded, limitProductIds);
  const limit = 3;
  const cursor = yield* subjectListing(guarded, limitProductIds, signed, { limit });
  if (cursor === undefined || cursor === '') {
    return yield* Effect.fail(new Error('D24 Retail: missing continuation'));
  }
  const continuation = { cursor, limit };
  const later = { ...guarded, reflectsCursor: (field: string) => field.includes(normalize(cursor)) };
  yield* subjectListing(later, limitProductIds, signed, continuation);
  yield* retail.revokeAccess;
  yield* verifyRefusal(yield* ask(later, 'subject', signed, continuation), 403);
  yield* subjectListing(later, limitProductIds);
  for (const question of questions) {
    yield* verifyRefusal(yield* ask(later, question, signed), 403);
  }
  yield* verifyDiscoveryRetailQuestionsRevoked(later, signed, limitProductIds);
  const guest = yield* readDiscoveryGuest(later);
  for (const question of questions) {
    yield* verifyDiscoveryListing(catalog, question, guest[question].body);
  }
  const proof = RetailProofSchema.make(Object.freeze({}));
  verified.set(proof, {
    catalog: new WeakRef(catalog),
    limitProductIds,
    marketId,
    profileId: retail.profileId,
    projectionRevision,
  });
  return { activation, proof };
});
