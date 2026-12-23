import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontNotFoundProblemSchema } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { StorefrontContentSchema } from '../../../packages/commerce-storefront-api-contracts/src/product-content.ts';
import type { seedDiscoveryContent } from './commerce-search-discovery-content.mts';

import { discoveryPrivateFacts } from './commerce-search-discovery-expected.mts';

interface ContentDetailInput {
  readonly bearer: Redacted.Redacted;
  readonly content: Pick<
    Effect.Success<ReturnType<typeof seedDiscoveryContent>>,
    'article' | 'draftRevisionId' | 'hidden' | 'page'
  >;
  readonly d24BaseUrl: string;
  readonly hits: readonly {
    readonly contentId: string;
    readonly language: string;
    readonly name: string;
    readonly useKey: string;
  }[];
}
const failure = () => new Error('D24 Guest: invalid Content detail exchange');
const json = Schema.fromJsonString(Schema.JsonObject);
const detail = Schema.decodeUnknownOption(StorefrontContentSchema, { onExcessProperty: 'error' });
const problem = Schema.decodeUnknownOption(StorefrontNotFoundProblemSchema, { onExcessProperty: 'error' });
const language = 'cs-CZ';

export const isDiscoveryContentDetail = (
  body: Schema.JsonObject,
  seed: ContentDetailInput['content']['page'],
  kind: 'PAGE' | 'ARTICLE',
  title: string,
) => {
  const text = Option.getOrUndefined(detail(body));
  return (
    text !== undefined &&
    text.changePosition > 0 &&
    isDeepStrictEqual(text, {
      ...seed,
      blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], subjects: [], type: 'paragraph' }],
      changePosition: text.changePosition,
      dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
      kind,
      language,
      mediaPublicUse: 'ANSWERED',
      title,
    })
  );
};

export const isDiscoveryContentMissing = ({
  body,
  correlationId,
}: {
  readonly body: Schema.JsonObject;
  readonly correlationId: string;
}) => {
  const code = 'CONTENT_NOT_FOUND';
  const entry = storefrontProblemCatalogue[code];
  return isDeepStrictEqual(Option.getOrUndefined(problem(body)), {
    _tag: 'StorefrontNotFoundProblem',
    code,
    correlationId,
    detail: entry.csCZ,
    messageKey: entry.messageKey,
    severity: 'error',
    status: 404,
    title: 'content not found',
    type: 'https://ontos.dev/problems/commerce-storefront/content-not-found',
  });
};

const read = Effect.fnUntraced(function* read(
  input: ContentDetailInput,
  useKey: string,
  contentId: string,
  expected: 200 | 404,
) {
  const correlationId = randomUUID();
  const token = Redacted.value(input.bearer);
  const query = new URLSearchParams({ language });
  query.set('contentId', contentId);
  const url = `${input.d24BaseUrl}/storefront/v1/contents/${useKey}?${query}`;
  const response = yield* HttpClient.get(url, {
    headers: { authorization: `Bearer ${token}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlationId },
  }).pipe(Effect.withTracerEnabled(false), Effect.mapError(failure));
  const { headers, status } = response;
  const body = yield* response.text.pipe(Effect.flatMap(Schema.decodeUnknownEffect(json)), Effect.mapError(failure));
  const fields = [
    ...Object.keys(headers),
    ...Object.values(headers),
    yield* Schema.encodeEffect(json)(body).pipe(Effect.mapError(failure)),
  ];
  const { hidden } = input.content;
  const privateValues = [
    token,
    ...Object.values(discoveryPrivateFacts),
    input.content.draftRevisionId,
    hidden.contentId,
    hidden.variantId,
    hidden.revisionId,
    'Horní hrnek tajný',
  ];
  if (
    status !== expected ||
    headers['x-correlation-id'] !== correlationId ||
    headers['cache-control'] !== 'no-store' ||
    headers['set-cookie'] !== undefined ||
    headers['www-authenticate'] !== undefined ||
    headers['content-type']?.split(';')[0] !== (expected === 200 ? 'application/json' : 'application/problem+json') ||
    privateValues.some((value) =>
      fields.some((field) => field.normalize('NFC').toLowerCase().includes(value.normalize('NFC').toLowerCase())),
    )
  ) {
    return yield* Effect.fail(failure());
  }
  return { body, correlationId };
});

export const verifyDiscoveryContentDetails = Effect.fn('Discovery.verifyContentDetails')(function* verifyContentDetails(
  input: ContentDetailInput,
) {
  const { article, hidden, page } = input.content;
  if (input.hits.length !== 2) {
    return yield* Effect.fail(failure());
  }
  const hits = new Map(input.hits.map((hit) => [hit.contentId, hit] as const));
  for (const [seed, kind, title] of [
    [page, 'PAGE', 'Horní hrnek průvodce'],
    [article, 'ARTICLE', 'Horní hrnek novinky'],
  ] as const) {
    const hit = hits.get(seed.contentId);
    if (hit?.useKey !== seed.useKey || hit.language !== language || hit.name !== title) {
      return yield* Effect.fail(failure());
    }
    const { body } = yield* read(input, hit.useKey, hit.contentId, 200);
    if (!isDiscoveryContentDetail(body, seed, kind, title)) {
      return yield* Effect.fail(failure());
    }
  }
  // Reuse a known selected key so a missing route or unknown use cannot explain the refusal.
  const refused = yield* read(input, page.useKey, hidden.contentId, 404);
  if (!isDiscoveryContentMissing(refused)) {
    return yield* Effect.fail(failure());
  }
  return yield* Effect.void;
});
