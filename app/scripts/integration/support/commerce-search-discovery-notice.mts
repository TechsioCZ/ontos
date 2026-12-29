import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchProductIdSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import type { Statement } from 'effect/sql';

import { observeCatalogProductDescriptionChangedWorker } from '../../../verticals/commerce-search/src/workers/observe-catalog-product-description-changed.worker.ts';
import { discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';

/**
 * G2 #1698 and G3 #1699 through the real Commerce Search notice workers, with no governed projection request.
 *
 * G2: Catalog renames a published Product. Only Catalog's own notice on its owner topic reaches Search. The notice
 * is a hint, never the data: it wakes the seller's continuation, which reads Current Catalog and publishes the name.
 * G3: the same notice is delivered again twice, then the older notice of the previous name. Each one is consumed
 * and wakes a reconciliation pass, but the public answer and every count stay exactly as they were.
 */
const locale = 'cs-CZ';
const listingQuery = discoveryLimitCorpus.query;
const marker = 'Smaragd';
const { 3: originalName } = discoveryLimitCorpus.products;
const renamedName = `${originalName} ${marker}`;
const routes = ['product-searches', 'searches', 'search-suggestions'] as const;
const { descriptor } = observeCatalogProductDescriptionChangedWorker;
const requestActionKey = 'commerce.search.request-search-projection-work';

interface Input {
  readonly admin: Statement.Constructor;
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  readonly legalEntityId: string;
  /** A published Czech Product whose localized facts are still at their first revision. */
  readonly productId: string;
  readonly tenantId: string;
}
interface Reconciled {
  readonly expectedCatalogBasis: CatalogSearchBasis;
  readonly projectionRevision: string;
  readonly requestId: string;
}
interface Controls<CycleError, BasisError, ReconcileError, RenameError, R> {
  readonly cycle: (
    requestId: string,
    expectedCatalogBasis: CatalogSearchBasis,
    acknowledged: Effect.Effect<boolean, Error>,
  ) => Effect.Effect<{ readonly projectionRevision: string }, CycleError, R>;
  readonly observeBasis: Effect.Effect<CatalogSearchBasis, BasisError, R>;
  readonly reconcile: Effect.Effect<Reconciled, ReconcileError, R>;
  readonly rename: (name: string) => Effect.Effect<number, RenameError, R>;
}

const failure = (reason: string) => new Error(`D26 owner notice: ${reason}`);
const isJsonObject = Schema.is(Schema.JsonObject);
const Item = Schema.Struct({ name: Schema.String, productId: CatalogSearchProductIdSchema });
type Hit = typeof Item.Type;
const decodeListing = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Item), total: Schema.optionalKey(Schema.Number) })),
);
// A continuation token is opaque and may differ between equal answers. Only its presence must not.
const opaqueCursors = (text: string) => text.replaceAll(/"nextCursor":"[^"]*"/gu, '"nextCursor":"continues"');

const ask = Effect.fnUntraced(function* ask(
  input: Pick<Input, 'bearer' | 'd24BaseUrl'>,
  route: (typeof routes)[number],
  query: string,
) {
  // Both result routes page Products: ask for the largest page, so a reordered hit cannot move off it.
  const request = route === 'search-suggestions' ? { locale, query } : { limit: 24, locale, query };
  const response = yield* HttpBody.json(request).pipe(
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
  const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
    Effect.mapError(() => failure(`${route} invalid body`)),
  );
  if (
    response.status !== 200 ||
    response.headers['cache-control'] !== 'no-store' ||
    response.headers['content-type']?.split(';')[0] !== 'application/json' ||
    !isJsonObject(body)
  ) {
    return yield* Effect.fail(failure(`${route} answered HTTP ${response.status}`));
  }
  return opaqueCursors(text);
});

/** Everything a Guest sees for the listing and the renamed Product, on every public search route. */
const observePublic = Effect.fnUntraced(function* observePublic(input: Pick<Input, 'bearer' | 'd24BaseUrl'>) {
  const answers = new Map<string, string>();
  for (const route of routes) {
    for (const query of [listingQuery, marker]) {
      answers.set(`${route}:${query}`, yield* ask(input, route, query));
    }
  }
  return answers;
});
type Answers = Effect.Success<ReturnType<typeof observePublic>>;
const listingOf = (answers: Answers, query: string) =>
  Option.getOrNull(decodeListing(answers.get(`product-searches:${query}`)));
const names = (items: readonly Hit[]) => new Map<string, string>(items.map(({ name, productId }) => [productId, name]));

const noticeRows = (input: Input) =>
  input.admin<{
    readonly delivery_id: string;
    readonly revision: number;
    readonly status: string;
    readonly succeeded: number;
  }>`
    select d.outbox_delivery_id::text as delivery_id, d.status, (m.payload_json->>'revision')::int as revision,
      (select count(*)::int from core.outbox_attempts a
        where a.outbox_delivery_id = d.outbox_delivery_id and a.finished_at is not null and a.error_message is null
      ) as succeeded
    from core.outbox_messages m
    join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
    where m.tenant_id = ${input.tenantId} and m.producer_module_key = ${descriptor.producerModuleKey}
      and m.topic = ${descriptor.topic} and m.matched_at is not null
      and m.payload_json->'productRef'->>'resourceId' = ${input.productId}
      and m.payload_json->>'locale' = ${locale}
      and d.worker_key = ${descriptor.workerKey} and d.consumer_module_key = ${descriptor.consumerModuleKey}
    order by revision
  `.pipe(Effect.mapError(() => failure('notice deliveries unreadable')));

const notices = Effect.fnUntraced(function* notices(input: Input) {
  const rows = yield* noticeRows(input);
  const [older, current, extra] = rows;
  if (older?.revision !== 1 || current?.revision !== 2 || extra !== undefined) {
    return yield* Effect.fail(failure(`expected one Search notice per Czech revision, got ${rows.length}`));
  }
  return { current, older };
});

/**
 * Core matches an owner's message to its subscribers asynchronously (the Shell matcher runs every second), so the
 * rename's notice appears as a Search delivery shortly after Catalog commits. Wait for it, never for a worker.
 */
const awaitMatchedNotices = (input: Input) =>
  noticeRows(input).pipe(
    Effect.tap((rows) => (rows.length >= 2 ? Effect.void : Effect.sleep('200 millis'))),
    Effect.repeat({ until: (rows) => rows.length >= 2 }),
    Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => Effect.void }),
    Effect.andThen(notices(input)),
  );

const governedRequests = (input: Input) =>
  input.admin<{ readonly requests: number }>`
    select count(*)::int as requests from core.action_invocations
    where tenant_id = ${input.tenantId} and legal_entity_id = ${input.legalEntityId}
      and action_key = ${requestActionKey}
  `.pipe(
    Effect.map((rows) => rows[0]?.requests ?? -1),
    Effect.mapError(() => failure('governed requests unreadable')),
  );

/** Delivered once more, as after a lost acknowledgement. Only a settled delivery of an ordinary notice may return. */
const redeliver = (input: Input, deliveryId: string) =>
  input.admin<{ readonly delivery_id: string }>`
    update core.outbox_deliveries d
    set status = 'pending', available_at = clock_timestamp(), claimed_by = null, claimed_at = null,
      claim_expires_at = null
    where d.outbox_delivery_id = ${deliveryId} and d.status = 'done'
      and exists (
        select 1 from core.outbox_messages m
        where m.outbox_message_id = d.outbox_message_id and m.completion_original_revision is null
      )
    returning d.outbox_delivery_id::text as delivery_id
  `.pipe(
    Effect.mapError(() => failure('notice could not be delivered again')),
    Effect.flatMap((rows) =>
      rows.length === 1 ? Effect.void : Effect.fail(failure('only a settled notice can be delivered again')),
    ),
  );

/** The delivery settled again with exactly one more successful attempt than before. */
const acknowledgedAfter = (input: Input, deliveryId: string, succeeded: number) =>
  noticeRows(input).pipe(
    Effect.map((rows) =>
      rows.some((row) => row.delivery_id === deliveryId && row.status === 'done' && row.succeeded === succeeded + 1),
    ),
  );

/** G2: the rename reaches Search only as Catalog's notice, and the Current name is what Guests then see. */
const publishRename = Effect.fnUntraced(function* publishRename<CycleError, BasisError, ReconcileError, RenameError, R>(
  input: Input,
  controls: Controls<CycleError, BasisError, ReconcileError, RenameError, R>,
) {
  const baseline = yield* controls.reconcile;
  const before = yield* observePublic(input);
  const listing = listingOf(before, listingQuery);
  if (
    listing === null ||
    names(listing.items).get(input.productId) !== originalName ||
    listingOf(before, marker)?.items.length !== 0
  ) {
    return yield* Effect.fail(failure('the Product is not published under its original name'));
  }
  const requests = yield* governedRequests(input);
  if ((yield* controls.rename(renamedName)) !== 2) {
    return yield* Effect.fail(failure('Catalog did not record the second Czech revision'));
  }
  // No worker runs: the notice waits, matched to the Search notice worker and not yet consumed.
  const { current } = yield* awaitMatchedNotices(input);
  if (current.status !== 'pending' || current.succeeded !== 0) {
    return yield* Effect.fail(failure('the rename notice was not waiting for the Search notice worker'));
  }
  const renamedBasis = yield* controls.observeBasis;
  if (BigInt(renamedBasis.sourceEpoch) <= BigInt(baseline.expectedCatalogBasis.sourceEpoch)) {
    return yield* Effect.fail(failure('Catalog did not advance its search basis'));
  }
  const published = yield* controls.cycle(
    baseline.requestId,
    renamedBasis,
    acknowledgedAfter(input, current.delivery_id, 0),
  );
  const after = yield* observePublic(input);
  const renamed = listingOf(after, marker);
  const relisted = listingOf(after, listingQuery);
  const expected = names(listing.items).set(input.productId, renamedName);
  if (
    published.projectionRevision === baseline.projectionRevision ||
    renamed?.items.length !== 1 ||
    !isDeepStrictEqual(names(renamed.items), new Map([[input.productId, renamedName]])) ||
    (renamed.total !== undefined && renamed.total !== 1) ||
    relisted?.items.length !== listing.items.length ||
    !isDeepStrictEqual(names(relisted.items), expected) ||
    relisted.total !== listing.total
  ) {
    return yield* Effect.fail(failure('Guests do not see the Current name after the notice'));
  }
  if ((yield* governedRequests(input)) !== requests) {
    return yield* Effect.fail(failure('the notice created a governed projection request'));
  }
  return { after, renamedBasis, requestId: baseline.requestId, requests };
});

export const runDiscoveryNotice = Effect.fnUntraced(function* runDiscoveryNotice<
  CycleError,
  BasisError,
  ReconcileError,
  RenameError,
  R,
>(input: Input, controls: Controls<CycleError, BasisError, ReconcileError, RenameError, R>) {
  const { after, renamedBasis, requestId, requests } = yield* publishRename(input, controls);
  // G3: the same notice twice more, then the older one. Every delivery is consumed, nothing public changes.
  const { current, older } = yield* notices(input);
  for (const [label, deliveryId] of [
    ['repeated', current.delivery_id],
    ['repeated again', current.delivery_id],
    ['older', older.delivery_id],
  ] as const) {
    const settled = (yield* noticeRows(input)).find((row) => row.delivery_id === deliveryId);
    if (settled?.status !== 'done') {
      return yield* Effect.fail(failure(`the ${label} notice was not settled before its redelivery`));
    }
    yield* redeliver(input, deliveryId);
    yield* controls.cycle(requestId, renamedBasis, acknowledgedAfter(input, deliveryId, settled.succeeded));
    if (!isDeepStrictEqual(yield* observePublic(input), after)) {
      return yield* Effect.fail(failure(`the ${label} notice changed a public answer or count`));
    }
  }
  if ((yield* governedRequests(input)) !== requests) {
    return yield* Effect.fail(failure('a redelivered notice created a governed projection request'));
  }
  return { renamedName };
});
