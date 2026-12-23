import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontProductSearchResultsSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { allAxisGroups, matchesAxisListing, validAxisIds } from './commerce-search-discovery-axis.mts';
import type { DiscoveryConfigurationProof } from './commerce-search-discovery-configuration.mts';
import { isDiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import type { DiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
type Omitted = 0 | 1 | 2;
interface Input {
  readonly axis: DiscoveryAxis;
  readonly bearer: Redacted.Redacted;
  readonly catalog: Catalog;
  readonly d24BaseUrl: string;
  readonly limitProductIds: readonly string[];
  readonly projectionRevision: string;
}
const CursorProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryCursorProof'));
export type DiscoveryCursorProof = typeof CursorProof.Type;
const verified = new WeakMap<
  object,
  {
    readonly catalog: WeakRef<Catalog>;
    readonly checkLocale: (revision: string) => Effect.Effect<void, Error, HttpClient.HttpClient>;
    readonly checkOmission: (omitted: Omitted) => Effect.Effect<void, Error, HttpClient.HttpClient>;
    readonly checkRevocation: Effect.Effect<void, Error, HttpClient.HttpClient>;
    readonly configuration: DiscoveryConfigurationProof;
    readonly revision: string;
    readonly startOrder: Effect.Effect<Effect.Effect<void, Error, HttpClient.HttpClient>, Error, HttpClient.HttpClient>;
  }
>();
export const isDiscoveryCursorProof = (
  proof: typeof Schema.Unknown.Type,
  catalog: Catalog,
  revision: string,
  configuration: DiscoveryConfigurationProof,
) => {
  const observation = Schema.is(CursorProof)(proof) ? verified.get(proof) : undefined;
  return (
    observation?.catalog.deref() === catalog &&
    observation.revision === revision &&
    observation.configuration === configuration
  );
};

const RevocationProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRevocationProof'));
export type DiscoveryRevocationProof = typeof RevocationProof.Type;
const revocations = new WeakMap<
  object,
  { readonly cursor: DiscoveryCursorProof; readonly detail: DiscoveryDetailProof }
>();
export const isDiscoveryRevocationProof = (
  proof: typeof Schema.Unknown.Type,
  cursor: DiscoveryCursorProof,
  detail: DiscoveryDetailProof,
) => {
  const receipt = Schema.is(RevocationProof)(proof) ? revocations.get(proof) : undefined;
  return receipt?.cursor === cursor && receipt.detail === detail;
};

const failure = () => new Error('D24 Guest: invalid cursor exchange');
const OrderProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryOrderProof'));
export type DiscoveryOrderProof = typeof OrderProof.Type;
const orders = new WeakMap<
  object,
  { readonly cursor: DiscoveryCursorProof; readonly revocation: DiscoveryRevocationProof }
>();
export const isDiscoveryOrderProof = (
  proof: typeof Schema.Unknown.Type,
  cursor: DiscoveryCursorProof,
  revocation: DiscoveryRevocationProof,
) => {
  const receipt = Schema.is(OrderProof)(proof) ? orders.get(proof) : undefined;
  return receipt?.cursor === cursor && receipt.revocation === revocation;
};

const isGeneration = Schema.is(Schema.String.check(Schema.isUUID()));
const OmissionProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryOmissionProof'));
export type DiscoveryOmissionProof = typeof OmissionProof.Type;
const omissions = new WeakMap<object, DiscoveryOrderProof>();
const attempted = new WeakSet<DiscoveryCursorProof>();
export const isDiscoveryOmissionProof = (proof: typeof Schema.Unknown.Type, order: DiscoveryOrderProof) =>
  Schema.is(OmissionProof)(proof) && omissions.has(proof) && omissions.get(proof) === order;

interface OmissionControls {
  readonly conflictFirst: Effect.Effect<void, Error>;
  readonly conflictSecond: Effect.Effect<void, Error>;
  readonly observe: (omitted: Omitted) => Effect.Effect<string, Error>;
}
export const verifyDiscoveryOmissions = Effect.fnUntraced(function* verifyDiscoveryOmissions(
  order: DiscoveryOrderProof,
  controls: OmissionControls,
) {
  const binding = orders.get(order);
  if (binding === undefined || revocations.get(binding.revocation)?.cursor !== binding.cursor) {
    return yield* Effect.fail(failure());
  }
  const receipt = verified.get(binding.cursor);
  if (receipt === undefined || attempted.has(binding.cursor)) {
    return yield* Effect.fail(failure());
  }
  attempted.add(binding.cursor);
  const generations = new Set<string>();
  for (const omitted of [0, 1, 2] as const) {
    const stage = Effect.gen(function* stage() {
      if (omitted === 1) {
        yield* controls.conflictFirst;
      } else if (omitted === 2) {
        yield* controls.conflictSecond;
      }
      const before = yield* controls.observe(omitted);
      if (!isGeneration(before) || before !== before.toLowerCase() || generations.has(before)) {
        yield* Effect.fail(failure());
      }
      yield* receipt.checkOmission(omitted);
      if ((yield* controls.observe(omitted)) !== before) {
        yield* Effect.fail(failure());
      }
      generations.add(before);
    });
    yield* stage.pipe(Effect.catchCause(() => Effect.fail(new Error(`D24 Guest: invalid omission stage ${omitted}`))));
  }
  const proof = OmissionProof.make(Object.freeze({}));
  omissions.set(proof, order);
  return proof;
});

export const startDiscoveryOrder = Effect.fnUntraced(function* startDiscoveryOrder(cursor: DiscoveryCursorProof) {
  const receipt = verified.get(cursor);
  if (receipt === undefined) {
    return yield* Effect.fail(failure());
  }
  const replay = yield* receipt.startOrder;
  return Effect.fnUntraced(function* finishOrder(revocation: DiscoveryRevocationProof) {
    if (revocations.get(revocation)?.cursor !== cursor) {
      return yield* Effect.fail(failure());
    }
    yield* replay;
    const proof = OrderProof.make(Object.freeze({}));
    orders.set(proof, { cursor, revocation });
    return proof;
  });
});

const paginationLimit = { limit: 2 };
const opaqueCursor = /^v1\.[a-z0-9-]{1,64}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u;
const ordered = { ...paginationLimit, facets: true, sort: 'TITLE_ASC' };
const relevance = { sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' } as const;
const { products, query } = discoveryLimitCorpus;
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const results = Schema.decodeUnknownOption(StorefrontProductSearchResultsSchema, { onExcessProperty: 'error' });
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));

const LocaleProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryLocaleProof'));
export type DiscoveryLocaleProof = typeof LocaleProof.Type;
const locales = new WeakMap<object, { readonly cursor: DiscoveryCursorProof; readonly revision: string }>();
export const isDiscoveryLocaleProof = (
  proof: typeof Schema.Unknown.Type,
  cursor: DiscoveryCursorProof,
  englishProjectionRevision: string,
): boolean => {
  const receipt = Schema.is(LocaleProof)(proof) ? locales.get(proof) : undefined;
  return receipt?.cursor === cursor && receipt.revision === englishProjectionRevision;
};
export const verifyDiscoveryLocaleChange = Effect.fnUntraced(function* verifyDiscoveryLocaleChange(
  cursor: DiscoveryCursorProof,
  englishProjectionRevision: string,
) {
  const receipt = verified.get(cursor);
  if (receipt === undefined || receipt.revision.split(':')[0] === englishProjectionRevision.split(':')[0]) {
    return yield* Effect.fail(failure());
  }
  yield* receipt.checkLocale(englishProjectionRevision);
  const proof = LocaleProof.make(Object.freeze({}));
  locales.set(proof, { cursor, revision: englishProjectionRevision });
  return proof;
});

export const verifyDiscoveryRevocation = Effect.fnUntraced(function* verifyDiscoveryRevocation(
  cursor: DiscoveryCursorProof,
  detail: DiscoveryDetailProof,
) {
  const receipt = verified.get(cursor);
  const catalog = receipt?.catalog.deref();
  if (receipt === undefined || catalog === undefined || !isDiscoveryDetailProof(detail, catalog, receipt.revision)) {
    return yield* Effect.fail(failure());
  }
  yield* receipt.checkRevocation;
  const proof = RevocationProof.make(Object.freeze({}));
  revocations.set(proof, { cursor, detail });
  return proof;
});

export const startDiscoveryCursor = Effect.fnUntraced(function* startDiscoveryCursor(input: Input) {
  const { axis, catalog, limitProductIds, projectionRevision } = input;
  const names = new Map(limitProductIds.map((id, index) => [id, products[index]]));
  if (!validAxisIds(axis, limitProductIds)) {
    return yield* Effect.fail(failure());
  }
  const correlations = new Set<string>();
  const privateValues = new Set([
    Redacted.value(input.bearer),
    catalog.hidden,
    catalog.hiddenVariant,
    projectionRevision,
    facts.intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
  ]);
  const leaks = (
    locale: string,
    fields: readonly string[],
    headers: readonly string[],
    next: Schema.Json | undefined,
  ) => {
    const forbidden =
      locale === discoveryEnglish.languageTag
        ? [...privateValues, facts.intent.permittedTitle, ...products]
        : [...privateValues];
    return (
      (Schema.is(Schema.String)(next) && headers.some((value) => value.includes(next))) ||
      forbidden.some((value) => fields.some((field) => field.includes(value)))
    );
  };
  const ask = Effect.fnUntraced(function* ask(
    text: string,
    status: 200 | 409,
    cursor?: string,
    pagination: Partial<typeof ordered> = paginationLimit,
    locale: string = facts.intent.languageTag,
  ) {
    const correlation = randomUUID();
    correlations.add(correlation);
    privateValues.add(correlation);
    if (cursor !== undefined) {
      privateValues.add(cursor);
    }
    const request = { ...pagination, locale, query: text };
    const response = yield* HttpBody.json(cursor === undefined ? request : { ...request, cursor }).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${input.d24BaseUrl}/storefront/v1/product-searches`, {
          body,
          headers: {
            authorization: `Bearer ${Redacted.value(input.bearer)}`,
            'ontos-channel': 'B2C',
            'x-correlation-id': correlation,
          },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(failure),
    );
    const raw = yield* response.text.pipe(Effect.mapError(failure));
    const body = Option.getOrUndefined(decode(raw));
    const { headers } = response;
    const received = headers['x-correlation-id'];
    if (body === undefined) {
      return yield* Effect.fail(failure());
    }
    const normalized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(body).pipe(
      Effect.mapError(failure),
    );
    const next = body['nextCursor'];
    const fields = [raw, normalized, ...Object.keys(headers), ...Object.values(headers)];
    if (
      response.status !== status ||
      !isCorrelation(received) ||
      correlations.has(received) ||
      headers['cache-control'] !== 'no-store' ||
      headers['set-cookie'] !== undefined ||
      headers['www-authenticate'] !== undefined ||
      headers['content-type']?.split(';')[0] !== (status === 200 ? 'application/json' : 'application/problem+json') ||
      leaks(locale, fields, Object.values(headers), next)
    ) {
      return yield* Effect.fail(failure());
    }
    correlations.add(received);
    if (status === 409) {
      const entry = storefrontProblemCatalogue.SEARCH_RESTART_REQUIRED;
      const expected = {
        _tag: 'StorefrontConflictProblem',
        code: 'SEARCH_RESTART_REQUIRED',
        correlationId: received,
        detail: entry.csCZ,
        messageKey: entry.messageKey,
        severity: 'error',
        status,
        title: 'search restart required',
        type: 'https://ontos.dev/problems/commerce-storefront/search-restart-required',
      };
      if (!isDeepStrictEqual(body, expected) || Object.values(headers).some((value) => value.includes(text))) {
        return yield* Effect.fail(failure());
      }
    }
    return body;
  });
  const hits = [0, 2, 5, 1, 3, 4].map((index) => ({
    link: discoveryUnavailableLink,
    matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
    name: products[index],
    productId: limitProductIds[index],
  }));
  const listing = (offset: number) => ({
    items: hits.slice(offset, offset + 2),
    sort: 'TITLE_ASC',
    sorts: discoveryOfferedSorts,
    state: 'results',
  });
  // An omitted Product never uses up a slot: Search refills the page from the following ones in the same order.
  // While omissions are being caught up, the page states neither a total nor a continuation.
  const checkOmission = Effect.fnUntraced(function* checkOmission(omitted: Omitted) {
    for (const hit of hits.slice(0, omitted)) {
      if (hit.productId === undefined || hit.name === undefined) {
        yield* Effect.fail(failure());
      } else {
        privateValues.add(hit.productId);
        privateValues.add(hit.name);
      }
    }
    const body = yield* ask(query, 200, undefined, { ...paginationLimit, sort: 'TITLE_ASC' });
    if (!isDeepStrictEqual(body, listing(omitted))) {
      yield* Effect.fail(failure());
    }
  });
  const facets = {
    items: allAxisGroups(axis),
    state: 'ready',
  };
  const ready = (body: Schema.JsonObject, offset: number, nextCursor?: string) => {
    const expected = { ...listing(offset), facets, total: products.length };
    return matchesAxisListing(body, nextCursor === undefined ? expected : { ...expected, nextCursor });
  };
  let revocationCursor: string | undefined;
  const startOrder = Effect.gen(function* startOrder() {
    const advance = Effect.fnUntraced(function* advance(offset: number, cursor?: string) {
      const body = yield* ask(query, 200, cursor, ordered);
      const next = body['nextCursor'];
      if (!Schema.is(Schema.String)(next) || !opaqueCursor.test(next) || !ready(body, offset, next)) {
        return yield* Effect.fail(failure());
      }
      privateValues.add(next);
      return next;
    });
    if (revocationCursor !== undefined) {
      return yield* Effect.fail(failure());
    }
    const first = yield* advance(0);
    const second = yield* advance(2, first);
    if (!ready(yield* ask(query, 200, second, ordered), 4)) {
      return yield* Effect.fail(failure());
    }
    // Both tokens continued successfully after ranking restoration. Replay each only once.
    revocationCursor = first;
    return Effect.gen(function* replayOrder() {
      yield* ask(query, 409, second, ordered);
      const fresh = yield* ask(query, 200, undefined, ordered);
      if (!isDeepStrictEqual(fresh, { ...listing(0), facets: { state: 'unavailable' } })) {
        yield* Effect.fail(failure());
      }
    });
  });
  const page = Effect.fnUntraced(function* page(cursor?: string) {
    const answer = Option.getOrUndefined(results(yield* ask(query, 200, cursor)));
    if (
      answer?.total !== products.length ||
      answer.items.length !== 2 ||
      answer.sort !== 'RELEVANCE' ||
      answer.facets !== undefined ||
      answer.nextCursor === undefined ||
      !opaqueCursor.test(answer.nextCursor) ||
      !answer.items.every(
        ({ exactTarget, link, matches, name, productId }) =>
          names.get(productId) === name &&
          exactTarget === undefined &&
          isDeepStrictEqual(link, discoveryUnavailableLink) &&
          matches.length > 0 &&
          matches.every((match) => match.kind === 'text' && match.field === 'PRODUCT_TITLE'),
      )
    ) {
      return yield* Effect.fail(failure());
    }
    const ids = new Set(answer.items.map(({ productId }) => productId));
    if (ids.size !== 2) {
      return yield* Effect.fail(failure());
    }
    privateValues.add(answer.nextCursor);
    return { cursor: answer.nextCursor, ids };
  });
  const continuePage = Effect.fnUntraced(function* continuePage(first: {
    readonly cursor: string;
    readonly ids: ReadonlySet<string>;
  }) {
    const second = yield* page(first.cursor);
    if ([...second.ids].some((id) => first.ids.has(id))) {
      yield* Effect.fail(failure());
    }
  });
  const first = yield* page();
  yield* continuePage(first);
  // Change a full ciphertext sextet, never trailing padding bits or the envelope.
  const { cursor } = first;
  const start = cursor.lastIndexOf('.') + 1;
  const altered = cursor.slice(0, start) + (cursor[start] === 'A' ? 'B' : 'A') + cursor.slice(start + 1);
  yield* ask(query, 409, altered);
  yield* ask(facts.title.query, 409, cursor);
  const afterActivation = Effect.fnUntraced(function* afterActivation(configuration: DiscoveryConfigurationProof) {
    yield* ask(query, 409, cursor);
    const fresh = yield* page();
    const checkLocale = Effect.fnUntraced(function* checkLocale(revision: string) {
      privateValues.add(revision);
      yield* continuePage(fresh);
      const locale = discoveryEnglish.languageTag;
      yield* ask(query, 409, fresh.cursor, paginationLimit, locale);
      const empty = yield* ask(query, 200, undefined, paginationLimit, locale);
      if (!isDeepStrictEqual(empty, { ...relevance, items: [], total: 0 })) {
        yield* Effect.fail(failure());
      }
      const { codeMatches, exactTarget, query: sku } = facts.exactSku;
      const localized = yield* ask(sku, 200, undefined, {}, locale);
      const item = {
        exactTarget: { kind: exactTarget.kind, variantId: catalog[exactTarget.variantId] },
        link: discoveryUnavailableLink,
        matches: codeMatches,
        name: discoveryEnglish.permittedTitle,
        productId: catalog.permitted,
      };
      if (!isDeepStrictEqual(localized, { ...relevance, items: [item], total: 1 })) {
        yield* Effect.fail(failure());
      }
    });
    const checkRevocation = Effect.gen(function* checkRevocation() {
      if (revocationCursor === undefined) {
        return yield* Effect.fail(failure());
      }
      privateValues.add(facts.title.query);
      privateValues.add(facts.exactSku.query);
      yield* ask(query, 409, revocationCursor, ordered);
      for (const text of [facts.title.query, facts.exactSku.query]) {
        const body = yield* ask(text, 200, undefined, {});
        if (!isDeepStrictEqual(body, { ...relevance, items: [] })) {
          yield* Effect.fail(failure());
        }
      }
      return yield* Effect.void;
    });
    const proof = CursorProof.make(Object.freeze({}));
    verified.set(proof, {
      catalog: new WeakRef(catalog),
      checkLocale,
      checkOmission,
      checkRevocation,
      configuration,
      revision: projectionRevision,
      startOrder,
    });
    return proof;
  });
  return { afterActivation };
});
