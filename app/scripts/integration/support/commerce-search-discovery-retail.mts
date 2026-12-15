import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { Cookies, HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import {
  StorefrontAuthenticationProblemSchema,
  StorefrontForbiddenProblemSchema,
  StorefrontUnavailableProblemSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  discoveryDualSku,
  discoveryEnglish,
  discoveryLimitCorpus,
  discoveryExpectedFacts,
  discoveryPrivateFacts,
} from './commerce-search-discovery-expected.mts';
import { servingRevision, verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

interface Storefront {
  readonly bearer: Redacted.Redacted;
  readonly correlations?: Set<string>;
  readonly d24BaseUrl: string;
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

interface RetailInput extends Storefront {
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly cccBaseUrl: string;
  readonly limitProductIds: readonly string[];
  readonly marketId: string;
  readonly projectionRevision: string;
  readonly retail: Retail;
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
  readonly retail: Retail;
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

const signIn = Effect.fnUntraced(function* signIn({ cccBaseUrl, retail }: RetailInput) {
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

const ask = Effect.fnUntraced(function* ask(
  storefront: Storefront,
  question: Parameters<typeof verifyDiscoveryListing>[1] | 'subject',
  selection?: Selection,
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
      ? { locale: facts.intent.languageTag, query: discoveryLimitCorpus.query, sort: 'TITLE_ASC' }
      : { locale: facts.intent.languageTag, query: facts[question].query };
  const response = yield* post(
    `${storefront.d24BaseUrl}/storefront/v1/product-searches`,
    session === undefined ? headers : { ...headers, 'ontos-customer-session': Redacted.value(session) },
    selection === undefined
      ? query
      : { ...query, retail: { marketId: selection.marketId, retailProfileId: selection.retail.profileId } },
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
    privateValues.some(
      (value) => body.includes(value) || Object.values(received).some((field) => field.includes(value)),
    )
  ) {
    return yield* Effect.fail(new Error(`D24 ${question}: private data in public response`));
  }
  return { body, correlationId, headers: received, status };
});

type Answer = Effect.Success<ReturnType<typeof ask>>;
const verifyRefusal = ({ body, correlationId, headers, status }: Answer, expected: 401 | 403 | 503) => {
  const code = ({ 401: 'CUSTOMER_SESSION_REQUIRED', 403: 'PROFILE_ACCESS_DENIED', 503: 'SEARCH_UNAVAILABLE' } as const)[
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
  const answer = yield* ask(client, 'title');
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

const listing = Effect.fnUntraced(function* listing(
  storefront: Storefront,
  question: Parameters<typeof verifyDiscoveryListing>[1],
  selection?: Selection,
) {
  const { body, correlationId, headers, status } = yield* ask(storefront, question, selection);
  if (status !== 200 || headers['content-type']?.split(';')[0] !== 'application/json') {
    return yield* Effect.fail(new Error(`D24 ${question}: expected a JSON listing, HTTP ${status}`));
  }
  return { body, correlationId, status };
});

export const readDiscoveryGuest = Effect.fn('Discovery.readGuest')(function* readGuest(storefront: Storefront) {
  return { exactSku: yield* listing(storefront, 'exactSku'), title: yield* listing(storefront, 'title') };
});

export const readDiscoveryPackage = (storefront: Storefront) => listing(storefront, 'packageGtin');

const canonicalId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const decodeSubject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const subjectListing = Effect.fnUntraced(function* subjectListing(
  client: Storefront,
  limitProductIds: readonly string[],
  privateHeaders: readonly string[],
  selection?: Selection,
) {
  const { body, headers, status } = yield* ask(client, 'subject', selection);
  const order = selection === undefined ? [0, 2, 5, 1, 3, 4] : [0, 2, 5, 3, 4];
  const items = order.map((index) => ({
    matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
    name: discoveryLimitCorpus.products[index],
    productId: limitProductIds[index],
  }));
  const fields = Object.entries(headers)
    .flat()
    .map((field) => field.toLowerCase());
  if (
    status !== 200 ||
    headers['content-type']?.split(';')[0] !== 'application/json' ||
    headers['www-authenticate'] !== undefined ||
    privateHeaders.some((value) => fields.some((field) => field.includes(value.toLowerCase()))) ||
    !isDeepStrictEqual(Option.getOrUndefined(decodeSubject(body)), {
      items,
      sort: 'TITLE_ASC',
      state: 'results',
      total: items.length,
    })
  ) {
    return yield* Effect.fail(new Error('D24 subject: invalid listing or disclosure'));
  }
  return yield* Effect.void;
});

/** Reuse the same Portal session after revocation: only the customer's access should have changed. */
export const runDiscoveryRetail = Effect.fn('Discovery.runRetail')(function* runRetail(input: RetailInput) {
  const { catalog, marketId, projectionRevision, retail } = input;
  const limitProductIds = [...input.limitProductIds];
  const privateIds = new Set([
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
    !canonicalId(retail.profileId) ||
    !canonicalId(marketId) ||
    limitProductIds.length !== discoveryLimitCorpus.products.length ||
    !limitProductIds.every(canonicalId) ||
    new Set(limitProductIds).size !== limitProductIds.length ||
    limitProductIds.some((id) => privateIds.has(id))
  ) {
    return yield* Effect.fail(new Error('Discovery: invalid subject identities'));
  }
  const client = { bearer: input.bearer, correlations: new Set<string>(), d24BaseUrl: input.d24BaseUrl };
  if (!servingRevision(projectionRevision)) {
    return yield* Effect.fail(new Error('Discovery: invalid Retail serving revision'));
  }
  for (const question of questions) {
    yield* verifyRefusal(yield* ask(client, question, { marketId, retail }), 401);
  }
  const signed = { marketId, retail, session: yield* signIn(input) };
  const cookie = Redacted.value(signed.session);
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
    cookie.slice(cookie.indexOf('=') + 1),
  ];
  yield* subjectListing(client, limitProductIds, privateHeaders);
  for (const question of questions) {
    const answer = yield* listing(client, question, signed);
    yield* verifyDiscoveryListing(catalog, question, answer.body);
  }
  yield* subjectListing(client, limitProductIds, privateHeaders, signed);
  yield* input.verifyDisclosure;
  yield* subjectListing(client, limitProductIds, privateHeaders);
  yield* retail.revokeAccess;
  for (const question of questions) {
    yield* verifyRefusal(yield* ask(client, question, signed), 403);
  }
  const guest = yield* readDiscoveryGuest(client);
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
  return proof;
});
