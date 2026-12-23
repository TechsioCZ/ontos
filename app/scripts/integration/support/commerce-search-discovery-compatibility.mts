import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  attributeFilter,
  axisListingDifference,
  axisQuestions,
  facetIds,
  matchesAxisListing,
  validAxisIds,
} from './commerce-search-discovery-axis.mts';
import type { AxisQuestion } from './commerce-search-discovery-axis.mts';
import { isDiscoveryActivationFor } from './commerce-search-discovery-configuration.mts';
import type { DiscoveryConfigurationProof } from './commerce-search-discovery-configuration.mts';
import {
  discoveryAxisSku,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryPrivateFacts,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { discoveryUnavailable, servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

interface Publication {
  readonly axis: DiscoveryAxis;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly groupsProof: DiscoveryGroupsProof;
  readonly limitProductIds: readonly string[];
  readonly projectionRevision: string;
}
interface Input extends Publication {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
}
interface Activated extends Publication {
  readonly configurationProof: DiscoveryConfigurationProof;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryCompatibilityProof'));
export type DiscoveryCompatibilityProof = typeof Proof.Type;
const receipts = new WeakMap<object, Activated>();
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const {
  1: { exactSku, intent },
} = discoveryExpectedFacts['guest-czech-mug'];

export const isDiscoveryCompatibilityProof = (proof: typeof Schema.Unknown.Type, input: Activated) => {
  const receipt = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    receipt !== undefined &&
    receipt.catalog === input.catalog &&
    receipt.groupsProof === input.groupsProof &&
    receipt.configurationProof === input.configurationProof &&
    receipt.projectionRevision === input.projectionRevision &&
    isDeepStrictEqual(receipt.axis, input.axis) &&
    isDeepStrictEqual(receipt.limitProductIds, input.limitProductIds)
  );
};

const browse = 'blue browse';
const red = 'SKU + red';
const blue = 'SKU + blue';
const questions = [browse, red, blue] as const;
const isListing = Schema.is(Schema.Literals(questions));
type Question = (typeof questions)[number];
const PolicySchema = Schema.Literals(['strict', 'broad']);
type Policy = typeof PolicySchema.Type;
const expected = (axis: DiscoveryAxis, policy: Policy, question: Question) => {
  const product = {
    link: discoveryUnavailableLink,
    matches: question === browse ? [] : exactSku.codeMatches,
    name: discoveryLimitCorpus.products[5],
    productId: axis.productId,
  };
  const hit =
    question === red ? { ...product, exactTarget: { kind: 'variant', variantId: axis.redVariantId } } : product;
  const items = policy === 'strict' && question === blue ? [] : [hit];
  return { items, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: items.length };
};
const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const invalidResponse = (headers: Readonly<Record<string, string>>, status: number, refused: boolean) =>
  status !== (refused ? 503 : 200) ||
  headers['cache-control'] !== 'no-store' ||
  headers['content-type']?.split(';')[0] !== (refused ? 'application/problem+json' : 'application/json') ||
  headers['authorization'] !== undefined ||
  headers['www-authenticate'] !== undefined ||
  headers['set-cookie'] !== undefined;
const expectedResponse = (question: Question | AxisQuestion, axis: DiscoveryAxis, policy: Policy, received: string) => {
  if (isListing(question)) {
    return expected(axis, policy, question);
  }
  return question.expected ?? discoveryUnavailable(received);
};
const matchesResponse = (
  answer: typeof Schema.Unknown.Type,
  question: Question | AxisQuestion,
  axis: DiscoveryAxis,
  policy: Policy,
  received: string,
) =>
  isListing(question) || question.expected === null
    ? isDeepStrictEqual(answer, expectedResponse(question, axis, policy, received))
    : matchesAxisListing(answer, question.expected);
const ask = Effect.fnUntraced(function* ask(
  input: Input,
  correlations: Set<string>,
  policy: Policy,
  question: Question | AxisQuestion,
) {
  const { axis, catalog } = input;
  const label = isListing(question) ? question : question.label;
  const failure = (reason: string) => new Error(`D24 compatibility ${policy} ${label}: ${reason}`);
  const transport = () => failure('transport failure');
  const correlation = randomUUID();
  correlations.add(correlation);
  const bearer = Redacted.value(input.bearer);
  const attributes = isListing(question)
    ? [attributeFilter(axis.attributeId, [question === red ? axis.redId : axis.blueId])]
    : question.attributes;
  const base = { filters: { attributes }, locale: intent.languageTag };
  const listing = question === browse ? base : { ...base, query: discoveryAxisSku };
  const request = isListing(question) ? listing : { ...base, facets: true };
  const response = yield* HttpBody.json(request).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${input.d24BaseUrl}/storefront/v1/product-searches`, {
        body,
        headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlation },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(transport),
  );
  const { headers, status } = response;
  const refused = !isListing(question) && question.expected === null;
  const received = headers['x-correlation-id'];
  if (
    invalidResponse(headers, status, refused) ||
    !isCorrelation(received) ||
    correlations.has(received.toLowerCase())
  ) {
    return yield* Effect.fail(failure('invalid response headers or status'));
  }
  correlations.add(received.toLowerCase());
  const body = yield* response.text.pipe(Effect.withTracerEnabled(false), Effect.mapError(transport));
  const answer = Option.getOrUndefined(decode(body));
  const headerFields = [...Object.keys(headers), ...Object.values(headers)].map(normalize);
  const publicIds = new Set(isListing(question) ? [] : question.publicIds);
  const normalizedBody = normalize(body);
  const secrets = [
    bearer,
    catalog.hidden,
    catalog.hiddenVariant,
    intent.hiddenTitle,
    ...Object.values(discoveryPrivateFacts),
    input.projectionRevision,
    axis.blueVariantId,
    ...(refused ? [axis.productId, discoveryAxisSku, discoveryLimitCorpus.products[5]] : []),
    ...facetIds(axis).filter((id) => !publicIds.has(id)),
    ...(question === red ? [] : [axis.redVariantId]),
  ];
  if (!matchesResponse(answer, question, axis, policy, received)) {
    const wanted = expectedResponse(question, axis, policy, received);
    return yield* Effect.fail(failure(`unexpected Product listing: ${axisListingDifference(answer, wanted, secrets)}`));
  }
  if (
    secrets.some((secret) => normalizedBody.includes(normalize(secret))) ||
    [...secrets, ...publicIds].some((secret) => headerFields.some((field) => field.includes(normalize(secret))))
  ) {
    return yield* Effect.fail(failure('private data in public response'));
  }
  return yield* Effect.void;
});

export const startDiscoveryCompatibility = Effect.fn('Discovery.startCompatibility')(function* start(input: Input) {
  const { bearer, catalog, d24BaseUrl, groupsProof, projectionRevision } = input;
  const publication = {
    axis: { ...input.axis },
    catalog,
    groupsProof,
    limitProductIds: [...input.limitProductIds],
    projectionRevision,
  };
  if (
    !validAxisIds(publication.axis, publication.limitProductIds) ||
    !servingRevision(projectionRevision) ||
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision)
  ) {
    return yield* Effect.fail(new Error('D24 compatibility strict: invalid owner identities'));
  }
  const correlations = new Set<string>();
  const observe = (policy: Policy) =>
    Effect.forEach(
      [...questions, ...axisQuestions(publication.axis)],
      (question) => ask({ ...publication, bearer, d24BaseUrl }, correlations, policy, question),
      { concurrency: 1, discard: true },
    );
  yield* observe('strict');
  return Effect.fn('Discovery.finishCompatibility')(function* finish(configurationProof: DiscoveryConfigurationProof) {
    if (!isDiscoveryActivationFor(configurationProof, groupsProof)) {
      return yield* Effect.fail(new Error('D24 compatibility broad: unrelated activation'));
    }
    yield* observe('broad');
    const proof = Proof.make(Object.freeze({}));
    receipts.set(proof, { ...publication, configurationProof });
    return proof;
  });
});
