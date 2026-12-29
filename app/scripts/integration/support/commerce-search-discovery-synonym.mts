import { randomUUID } from 'node:crypto';

import { CatalogSearchProductIdSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { discoveryRetiredSynonym } from './commerce-search-discovery-configuration.mts';

/**
 * G4 #1700: the Search owner retires an active Czech synonym. Before retirement the alias alone finds exactly
 * what its target finds, and pages through it with a continuation. After retirement the old continuation must
 * restart, the alias matches nothing on any route, the target and the other rules keep working.
 */
const locale = 'cs-CZ';
const { alias, target } = discoveryRetiredSynonym;

interface Input {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  /** A Product another, still active Czech rule matches by synonym. */
  readonly synonymProductId: string;
}
interface Controls<ActivationError, R> {
  readonly activate: (step: 'add' | 'retire') => Effect.Effect<void, ActivationError, R>;
}

const failure = (reason: string) => new Error(`D26 retired synonym: ${reason}`);
const json = Schema.fromJsonString(Schema.JsonObject);
const Match = Schema.Struct({ mechanism: Schema.String });
const Item = Schema.Struct({ matches: Schema.Array(Match), productId: CatalogSearchProductIdSchema });
const Page = Schema.Struct({ items: Schema.Array(Item), nextCursor: Schema.optionalKey(Schema.String) });
const Suggestions = Schema.Struct({ groups: Schema.Array(Schema.Struct({ items: Schema.Array(Schema.Unknown) })) });
const Problem = Schema.Struct({ code: Schema.String });

const exchange = Effect.fnUntraced(function* exchange(
  input: Input,
  route: 'product-searches' | 'search-suggestions',
  request: { readonly cursor?: string; readonly limit?: number; readonly query: string },
) {
  const response = yield* HttpBody.json({ ...request, locale }).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(input.bearer)}`,
          'ontos-channel': 'B2C',
          'x-correlation-id': randomUUID(),
        },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure(`${route} transport failure`)),
  );
  const text = yield* response.text.pipe(Effect.mapError(() => failure(`${route} unreadable`)));
  if (response.headers['cache-control'] !== 'no-store') {
    return yield* Effect.fail(failure(`${route} answer may be cached`));
  }
  const body = yield* Schema.decodeUnknownEffect(json)(text).pipe(
    Effect.mapError(() => failure(`${route} invalid body`)),
  );
  return { body, contentType: response.headers['content-type']?.split(';')[0], status: response.status };
});

const page = Effect.fnUntraced(function* page(input: Input, query: string, limit: number, cursor?: string) {
  const { body, contentType, status } = yield* exchange(
    input,
    'product-searches',
    cursor === undefined ? { limit, query } : { cursor, limit, query },
  );
  if (status !== 200 || contentType !== 'application/json' || !Schema.is(Page)(body)) {
    return yield* Effect.fail(failure(`"${query}" answered HTTP ${status}`));
  }
  return body;
});

/** Every Product the query finds, on one full page. */
const everything = Effect.fnUntraced(function* everything(input: Input, query: string) {
  const { items, nextCursor } = yield* page(input, query, 24);
  if (nextCursor !== undefined) {
    return yield* Effect.fail(failure(`"${query}" needs more than one page`));
  }
  return items;
});

const ids = (items: readonly (typeof Item.Type)[]) => new Set<string>(items.map(({ productId }) => productId));
const sameIds = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((id) => right.has(id));
const bySynonym = (item: typeof Item.Type) => item.matches.some(({ mechanism }) => mechanism === 'SYNONYM');

/** While the rule is active the alias finds what its target finds and continues. One continuation stays unused. */
const activate = Effect.fnUntraced(function* activate<ActivationError, R>(
  input: Input,
  controls: Controls<ActivationError, R>,
) {
  const direct = ids(yield* everything(input, target));
  if (direct.size < 2 || (yield* everything(input, alias)).length !== 0) {
    return yield* Effect.fail(failure('the alias must be unknown and its target must find at least two Products'));
  }
  yield* controls.activate('add');
  const expanded = yield* everything(input, alias);
  if (!sameIds(ids(expanded), direct) || !expanded.every(bySynonym)) {
    return yield* Effect.fail(failure('the active synonym does not find exactly what its target finds'));
  }
  const first = yield* page(input, alias, 1);
  const [firstHit] = first.items;
  if (firstHit === undefined || first.nextCursor === undefined) {
    return yield* Effect.fail(failure('the synonym result has no continuation'));
  }
  const second = yield* page(input, alias, 1, first.nextCursor);
  const [secondHit] = second.items;
  if (secondHit === undefined || secondHit.productId === firstHit.productId || !direct.has(secondHit.productId)) {
    return yield* Effect.fail(failure('the synonym continuation did not continue'));
  }
  const { nextCursor: kept } = yield* page(input, alias, 1);
  if (kept === undefined) {
    return yield* Effect.fail(failure('the synonym result has no continuation to keep'));
  }
  return { direct, kept };
});

const isRestart = (answer: Effect.Success<ReturnType<typeof exchange>>) =>
  answer.status === 409 &&
  answer.contentType === 'application/problem+json' &&
  Schema.is(Problem)(answer.body) &&
  answer.body.code === 'SEARCH_RESTART_REQUIRED' &&
  answer.body['messageKey'] === storefrontProblemCatalogue.SEARCH_RESTART_REQUIRED.messageKey;

export const runDiscoverySynonymRetirement = Effect.fnUntraced(function* runDiscoverySynonymRetirement<
  ActivationError,
  R,
>(input: Input, controls: Controls<ActivationError, R>) {
  const { direct, kept } = yield* activate(input, controls);
  yield* controls.activate('retire');
  const replay = yield* exchange(input, 'product-searches', { cursor: kept, limit: 1, query: alias });
  if (!isRestart(replay)) {
    return yield* Effect.fail(failure(`the old continuation answered HTTP ${replay.status} instead of a restart`));
  }
  if ((yield* everything(input, alias)).length !== 0) {
    return yield* Effect.fail(failure('the retired synonym still matches Products'));
  }
  const suggested = yield* exchange(input, 'search-suggestions', { query: alias });
  if (
    suggested.status !== 200 ||
    !Schema.is(Suggestions)(suggested.body) ||
    suggested.body.groups.some(({ items }) => items.length !== 0)
  ) {
    return yield* Effect.fail(failure('the retired synonym still suggests results'));
  }
  if (!sameIds(ids(yield* everything(input, target)), direct)) {
    return yield* Effect.fail(failure('retirement changed what the target finds'));
  }
  const other = yield* everything(input, 'TV držák');
  if (!other.some((item) => item.productId === input.synonymProductId && bySynonym(item))) {
    return yield* Effect.fail(failure('retiring one rule ended another active rule'));
  }
  return yield* Effect.void;
});
