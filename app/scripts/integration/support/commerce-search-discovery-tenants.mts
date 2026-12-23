import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontApplicationIdSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { discoveryAnswerDifference } from './commerce-search-discovery-answers.mts';
import { isDiscoveryStorefrontActivation } from './commerce-search-discovery-configuration.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryDeniedProduct,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryPrivateFacts,
  discoverySecondCorpus,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupsProof, isDiscoveryMembershipProof } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

export interface DiscoveryTenantScope {
  readonly clientId: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly storefrontAppId: string;
  readonly storefrontRegistrationId: string;
  readonly tenantId: string;
}
export interface DiscoveryTenantPair {
  readonly first: DiscoveryTenantScope & {
    readonly deniedProductId: string;
    readonly deniedVariantId: string;
  };
  readonly second: DiscoveryTenantScope & {
    readonly englishProjectionRevision: string;
    readonly productIds: readonly string[];
    readonly projectionRevision: string;
    readonly variantIds: readonly string[];
  };
}
type Receipt = Parameters<typeof isDiscoveryMembershipProof>[0] & {
  readonly englishProjectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
};
type Controls = Pick<Receipt, 'configurationProof' | 'productsOnlyProof'>;
interface Input extends Omit<Receipt, keyof Controls> {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  readonly observeGuestVisibility: Effect.Effect<readonly [string, string], Error>;
  readonly secondBearer: Redacted.Redacted;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryTenantsProof'));
export type DiscoveryTenantsProof = typeof Proof.Type;
const receipts = new WeakMap<
  object,
  Receipt & {
    readonly relevance: Effect.Effect<void, Error, HttpClient.HttpClient>;
    readonly snapshot: Receipt['catalog'];
  }
>();
export const isDiscoveryTenantsProof = (proof: typeof Schema.Unknown.Type, input: Receipt) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.groupsProof === input.groupsProof &&
    saved.configurationProof === input.configurationProof &&
    saved.productsOnlyProof === input.productsOnlyProof &&
    saved.projectionRevision === input.projectionRevision &&
    saved.englishProjectionRevision === input.englishProjectionRevision &&
    isDeepStrictEqual(saved.limitProductIds, input.limitProductIds) &&
    isDeepStrictEqual(saved.tenants, input.tenants) &&
    isDeepStrictEqual(saved.snapshot, input.catalog)
  );
};

const {
  1: { exactSku, intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const scopeIds = (scope: DiscoveryTenantScope) => [
  scope.tenantId,
  scope.legalEntityId,
  scope.storefrontRegistrationId,
  scope.marketId,
  scope.clientId,
];
const validId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const opaque = /^v1\.[a-z0-9-]{1,64}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const normalize = (s: string) => s.normalize('NFC').toLowerCase();
const allowed = new Set([
  'cache-control',
  'content-type',
  'content-length',
  'content-encoding',
  'connection',
  'date',
  'keep-alive',
  'transfer-encoding',
  'vary',
  'x-correlation-id',
]);
const failure = () => new Error('D24 tenants: invalid discovery exchange');
const mismatch = (difference: string) => new Error(`D24 tenants: invalid discovery exchange: ${difference}`);
export const observeDiscoverySecondRelevance = (proof: DiscoveryTenantsProof, input: Receipt) => {
  const saved = receipts.get(proof);
  return saved && isDiscoveryTenantsProof(proof, input) ? saved.relevance : Effect.fail(failure());
};
const conflict = (correlationId: string) => ({
  _tag: 'StorefrontConflictProblem',
  code: 'SEARCH_RESTART_REQUIRED',
  correlationId,
  detail: storefrontProblemCatalogue.SEARCH_RESTART_REQUIRED.csCZ,
  messageKey: storefrontProblemCatalogue.SEARCH_RESTART_REQUIRED.messageKey,
  severity: 'error',
  status: 409,
  title: 'search restart required',
  type: 'https://ontos.dev/problems/commerce-storefront/search-restart-required',
});
const title = (name: string, productId: string | undefined, mechanism = 'DIRECT') => ({
  link: discoveryUnavailableLink,
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism }],
  name,
  productId,
});
const sku = (name: string, productId: string | undefined, variantId: string | undefined) => ({
  exactTarget: { kind: exactSku.exactTarget.kind, variantId },
  link: discoveryUnavailableLink,
  matches: exactSku.codeMatches,
  name,
  productId,
});
const listing = (item?: ReturnType<typeof title> | ReturnType<typeof sku>) => ({
  items: item === undefined ? [] : [item],
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: item === undefined ? 0 : 1,
});
const page = (item: ReturnType<typeof title>, total: number) => ({
  items: [item],
  sort: 'TITLE_ASC',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total,
});
const english = (query: string) => ({ locale: discoveryEnglish.languageTag, query });
const ordered = { limit: 1, locale: intent.languageTag, query: discoveryLimitCorpus.query, sort: 'TITLE_ASC' };
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject));
const observeWith = (input: Input, protectedValues: readonly string[]) => {
  const {
    catalog,
    limitProductIds,
    tenants: { second },
  } = input;
  const correlations = new Set<string>();
  const secrets = new Set(protectedValues.map(normalize));
  const validCursor = Schema.is(
    Schema.String.check(
      Schema.makeFilter(
        (value) => opaque.test(value) && ![...secrets].some((secret) => normalize(value).includes(secret)),
      ),
    ),
  );
  const exchange = Effect.fnUntraced(function* exchange(
    route: 'product-searches' | 'searches' | 'search-suggestions',
    side: 'first' | 'second',
    request: { readonly cursor?: string; readonly locale: string; readonly query: string },
    expectedStatus: 200 | 409,
  ) {
    const sent = randomUUID();
    correlations.add(sent);
    secrets.add(sent);
    const bearer = Redacted.value(side === 'first' ? input.bearer : input.secondBearer);
    const response = yield* HttpBody.json(request).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
          body,
          headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(failure),
    );
    const { headers, status } = response;
    const received = headers['x-correlation-id'];
    const fields = Object.values(headers).map(normalize);
    if (
      status !== expectedStatus ||
      headers['cache-control'] !== 'no-store' ||
      headers['content-type']?.split(';')[0] !==
        (expectedStatus === 409 ? 'application/problem+json' : 'application/json') ||
      Object.keys(headers).some((key) => !allowed.has(key)) ||
      !isCorrelation(received) ||
      correlations.has(normalize(received)) ||
      fields.some(
        (field) =>
          field.includes(normalize(request.query)) ||
          field.includes('v1.') ||
          [...secrets].some((secret) => field.includes(secret)),
      )
    ) {
      return yield* Effect.fail(failure());
    }
    correlations.add(normalize(received));
    secrets.add(normalize(received));
    const raw = yield* response.text.pipe(Effect.withTracerEnabled(false), Effect.mapError(failure));
    const answer = Option.getOrUndefined(decode(raw));
    if (answer === undefined) {
      return yield* Effect.fail(failure());
    }
    const wire = normalize(raw);
    const decoded = normalize(yield* encode(answer).pipe(Effect.mapError(failure)));
    if ([...secrets].some((secret) => wire.split(secret).length > decoded.split(secret).length)) {
      return yield* Effect.fail(failure());
    }
    return { answer, received };
  });
  const ask = Effect.fnUntraced(function* ask(
    side: 'first' | 'second',
    request: { readonly cursor?: string; readonly locale: string; readonly query: string },
    expected: ReturnType<typeof listing> | 'restart',
    more = false,
  ) {
    const restart = expected === 'restart';
    const { answer, received } = yield* exchange('product-searches', side, request, restart ? 409 : 200);
    const next = answer['nextCursor'];
    const target = restart ? conflict(received) : expected;
    const wanted = more === true ? { ...target, nextCursor: next } : target;
    if (!isDeepStrictEqual(answer, wanted)) {
      return yield* Effect.fail(mismatch(discoveryAnswerDifference(wanted, answer, [...secrets])));
    }
    if (more === true) {
      if (!validCursor(next)) {
        return yield* Effect.fail(failure());
      }
      secrets.add(normalize(next));
      return next;
    }
    return null;
  });
  const relevanceRequest = { locale: intent.languageTag, query: discoveryLimitCorpus.query };
  // Both direct title hits have equal field scores; the complete title breaks the tie.
  const items = discoverySecondCorpus.products.map((name, index) => title(name, second.productIds[index]));
  const relevance = Effect.asVoid(
    ask('second', relevanceRequest, {
      items,
      sort: 'RELEVANCE',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: 2,
    }),
  );
  const observe = Effect.fnUntraced(function* observe(active: boolean) {
    const code = { locale: intent.languageTag, query: intent.permittedSku };
    const firstSku = listing(sku(intent.permittedTitle, catalog.permitted, catalog.permittedVariant));
    const secondSku = listing(sku(discoverySecondCorpus.products[0], second.productIds[0], second.variantIds[0]));
    const yellow = listing(title(discoveryEnglish.products[4], limitProductIds[4]));
    const amber = listing(title(discoverySecondCorpus.englishProducts[0], second.productIds[0]));
    const empty = listing();
    const golden = active ? listing(title(discoveryEnglish.products[4], limitProductIds[4], 'SYNONYM')) : empty;

    for (const [request, a, b] of [
      [code, firstSku, secondSku],
      [english('yellow'), yellow, amber],
      [english('golden'), golden, empty],
      [english('phone'), yellow, empty],
      [english('amber'), empty, amber],
      [code, firstSku, secondSku],
    ] as const) {
      yield* ask('first', request, a);
      yield* ask('second', request, b);
    }
    const firstPage = (index: 0 | 2) => page(title(discoveryLimitCorpus.products[index], limitProductIds[index]), 6);
    const secondPage = (index: 0 | 1) =>
      page(title(discoverySecondCorpus.products[index], second.productIds[index]), 2);
    const a = yield* ask('first', ordered, firstPage(0), true);
    const b = yield* ask('second', ordered, secondPage(0), true);
    if (a === null || b === null) {
      return yield* Effect.fail(failure());
    }
    yield* ask('first', { ...ordered, cursor: b }, 'restart');
    yield* ask('second', { ...ordered, cursor: a }, 'restart');
    yield* ask('first', { ...ordered, cursor: a }, firstPage(2), true);
    yield* ask('second', { ...ordered, cursor: b }, secondPage(1));
    if (!active) {
      return yield* Effect.void;
    }
    // Both stores have matching public mugs. A also has two matching, explicitly denied Products.
    const visibility = input.observeGuestVisibility.pipe(Effect.mapError(failure));
    const before = yield* visibility;
    if (before.length !== 2 || !validId(before[0]) || !validId(before[1]) || before[0] === before[1]) {
      return yield* Effect.fail(failure());
    }
    const expectedEpochs = [...before];
    for (const epoch of expectedEpochs) {
      secrets.add(epoch);
    }
    const czech = (query: string) => ({ locale: intent.languageTag, query });
    for (const [request, own, other] of [
      [
        czech('hrnek'),
        listing(title(intent.permittedTitle, catalog.permitted)),
        listing(title(discoverySecondCorpus.products[0], second.productIds[0])),
      ],
      [english('mug'), listing(title(discoveryEnglish.permittedTitle, catalog.permitted)), amber],
      [czech('skrytý'), empty, empty],
      [czech('soukromý'), empty, empty],
      [english('hidden'), empty, empty],
      [english('private'), empty, empty],
    ] as const) {
      yield* ask('first', request, own);
      yield* ask('second', request, other);
    }

    // B switched Content off with its title field (fieldset activation): a disabled group, never an empty one.
    const { answer: full } = yield* exchange('searches', 'second', relevanceRequest, 200);
    if (
      !isDeepStrictEqual(full, {
        categories: { items: [], state: 'ready' },
        content: { state: 'disabled' },
        groupOrder: discoveryDefaultGroupOrder,
        products: { items, total: 2 },
        state: 'results',
      })
    ) {
      return yield* Effect.fail(failure());
    }
    const { answer: suggest } = yield* exchange('search-suggestions', 'second', relevanceRequest, 200);
    if (
      !isDeepStrictEqual(suggest, {
        groups: [
          { group: 'PRODUCTS', items },
          { group: 'CATEGORIES', items: [] },
        ],
        state: 'suggestions',
      })
    ) {
      return yield* Effect.fail(failure());
    }
    if (!isDeepStrictEqual(expectedEpochs, yield* visibility)) {
      return yield* Effect.fail(failure());
    }
    return yield* Effect.void;
  });
  return { observe, relevance };
};
export const startDiscoveryTenants = Effect.fn('Discovery.startTenants')(function* start(input: Input) {
  const { bearer, catalog, d24BaseUrl, englishProjectionRevision, groupsProof, projectionRevision, secondBearer } =
    input;
  const limitProductIds = [...input.limitProductIds];
  const tenants = structuredClone(input.tenants);
  const { first, second } = tenants;
  const snapshot = { ...catalog };
  const revisions = [
    projectionRevision,
    englishProjectionRevision,
    second.projectionRevision,
    second.englishProjectionRevision,
  ];
  const tokens = [Redacted.value(bearer), Redacted.value(secondBearer)];
  if (
    !revisions.every(servingRevision) ||
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision) ||
    !Schema.is(StorefrontApplicationIdSchema)(first.storefrontAppId) ||
    first.storefrontAppId !== second.storefrontAppId ||
    tokens.some((token) => !token.trim()) ||
    tokens[0] === tokens[1] ||
    limitProductIds.length !== 6 ||
    second.productIds.length !== 2 ||
    second.variantIds.length !== 2
  ) {
    return yield* Effect.fail(failure());
  }
  const ids = [
    ...scopeIds(first),
    first.deniedProductId,
    first.deniedVariantId,
    ...scopeIds(second),
    snapshot.hidden,
    snapshot.hiddenVariant,
    snapshot.permitted,
    snapshot.permittedVariant,
    ...limitProductIds,
    ...second.productIds,
    ...second.variantIds,
    ...revisions.map((r) => r.split(':')[0] ?? ''),
  ];
  if (!ids.every(validId) || new Set(ids).size !== ids.length) {
    return yield* Effect.fail(failure());
  }
  const publication = { catalog, englishProjectionRevision, groupsProof, limitProductIds, projectionRevision, tenants };
  const { observe, relevance } = observeWith(
    {
      ...publication,
      bearer,
      catalog: snapshot,
      d24BaseUrl,
      observeGuestVisibility: input.observeGuestVisibility,
      secondBearer,
    },
    [
      ...ids,
      ...tokens,
      first.storefrontAppId,
      discoveryDeniedProduct.title,
      discoveryDeniedProduct.englishTitle,
      intent.hiddenTitle,
      intent.permittedTitle,
      intent.permittedSku,
      discoveryEnglish.hiddenTitle,
      discoveryEnglish.permittedTitle,
      ...discoveryEnglish.products,
      ...discoveryLimitCorpus.products,
      ...discoverySecondCorpus.products,
      ...discoverySecondCorpus.englishProducts,
      ...Object.values(discoveryPrivateFacts),
    ],
  );
  yield* observe(false);
  let used = false;
  return Effect.fn('Discovery.finishTenants')(function* finish({ configurationProof, productsOnlyProof }: Controls) {
    const receipt = { ...publication, configurationProof, productsOnlyProof };
    if (
      used ||
      !isDeepStrictEqual(snapshot, catalog) ||
      !isDiscoveryMembershipProof(receipt) ||
      !isDiscoveryStorefrontActivation(configurationProof, first)
    ) {
      return yield* Effect.fail(failure());
    }
    used = true;
    yield* observe(true);
    if (!isDeepStrictEqual(snapshot, catalog)) {
      return yield* Effect.fail(failure());
    }
    const proof = Proof.make(Object.freeze({}));
    receipts.set(proof, { ...receipt, relevance, snapshot });
    return proof;
  });
});
