import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontProductSearchResultsSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { DiscoveryConfigurationProof } from './commerce-search-discovery-configuration.mts';
import { isDiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import type { DiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import { discoveryExpectedFacts, discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface Input {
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
    readonly checkRevocation: Effect.Effect<void, Error, HttpClient.HttpClient>;
    readonly configuration: DiscoveryConfigurationProof;
    readonly revision: string;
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

const paginationLimit = { limit: 2 };
const { products, query } = discoveryLimitCorpus;
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const results = Schema.decodeUnknownOption(StorefrontProductSearchResultsSchema, { onExcessProperty: 'error' });
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const failure = () => new Error('D24 Guest: invalid cursor exchange');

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
  const { catalog, limitProductIds, projectionRevision } = input;
  const names = new Map(limitProductIds.map((id, index) => [id, products[index]]));
  if (names.size !== products.length || limitProductIds.length !== products.length) {
    return yield* Effect.fail(failure());
  }
  const correlations = new Set<string>();
  const privateValues = new Set([
    Redacted.value(input.bearer),
    catalog.hidden,
    catalog.hiddenVariant,
    projectionRevision,
    facts.intent.hiddenTitle,
  ]);
  const ask = Effect.fnUntraced(function* ask(
    text: string,
    status: 200 | 409,
    cursor?: string,
    pagination: { readonly limit?: number } = paginationLimit,
  ) {
    const correlation = randomUUID();
    correlations.add(correlation);
    privateValues.add(correlation);
    if (cursor !== undefined) {
      privateValues.add(cursor);
    }
    const request = { ...pagination, locale: facts.intent.languageTag, query: text };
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
      (Schema.is(Schema.String)(next) && Object.values(headers).some((value) => value.includes(next))) ||
      !isCorrelation(received) ||
      correlations.has(received) ||
      headers['cache-control'] !== 'no-store' ||
      headers['set-cookie'] !== undefined ||
      headers['www-authenticate'] !== undefined ||
      headers['content-type']?.split(';')[0] !== (status === 200 ? 'application/json' : 'application/problem+json') ||
      [...privateValues].some((value) => fields.some((field) => field.includes(value)))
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
  const page = Effect.fnUntraced(function* page(cursor?: string) {
    const answer = Option.getOrUndefined(results(yield* ask(query, 200, cursor)));
    if (
      answer?.total !== products.length ||
      answer.items.length !== 2 ||
      answer.sort !== 'RELEVANCE' ||
      answer.facets !== undefined ||
      answer.nextCursor === undefined ||
      !/^v1\.[a-z0-9-]{1,64}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u.test(answer.nextCursor) ||
      !answer.items.every(
        ({ exactTarget, matches, name, productId }) =>
          names.get(productId) === name &&
          exactTarget === undefined &&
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
  const first = yield* page();
  const second = yield* page(first.cursor);
  if ([...second.ids].some((id) => first.ids.has(id))) {
    return yield* Effect.fail(failure());
  }
  // Change a full ciphertext sextet, never trailing padding bits or the envelope.
  const { cursor } = first;
  const start = cursor.lastIndexOf('.') + 1;
  const altered = cursor.slice(0, start) + (cursor[start] === 'A' ? 'B' : 'A') + cursor.slice(start + 1);
  yield* ask(query, 409, altered);
  yield* ask(facts.title.query, 409, cursor);
  const afterActivation = Effect.fnUntraced(function* afterActivation(configuration: DiscoveryConfigurationProof) {
    yield* ask(query, 409, cursor);
    const fresh = yield* page();
    const checkRevocation = Effect.gen(function* checkRevocation() {
      privateValues.add(facts.title.query);
      privateValues.add(facts.exactSku.query);
      yield* ask(query, 409, fresh.cursor);
      for (const text of [facts.title.query, facts.exactSku.query]) {
        const body = yield* ask(text, 200, undefined, {});
        if (!isDeepStrictEqual(body, { items: [], sort: 'RELEVANCE', state: 'results' })) {
          yield* Effect.fail(failure());
        }
      }
    });
    const proof = CursorProof.make(Object.freeze({}));
    verified.set(proof, {
      catalog: new WeakRef(catalog),
      checkRevocation,
      configuration,
      revision: projectionRevision,
    });
    return proof;
  });
  return { afterActivation };
});
