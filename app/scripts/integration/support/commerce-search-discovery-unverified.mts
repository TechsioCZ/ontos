import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Schema } from 'effect';
import type { Statement } from 'effect/sql';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Input {
  readonly admin: Statement.Constructor;
  readonly requestId: string;
  readonly second: DiscoveryTenantPair['second'];
}

const row = Schema.Struct({
  abandoned: Schema.Literal(true),
  attempts: Schema.NonEmptyString,
  closed: Schema.Literal(true),
  history: Schema.NonEmptyString,
  language: Schema.Literals(['cs-CZ', 'en-US']),
  recovered: Schema.Literal(true),
  retired: Schema.Literal(true),
  runner: Schema.NonEmptyString,
  slice: Schema.NonEmptyString,
});
const decode = Schema.decodeUnknownOption(Schema.Tuple([row, row]), { onExcessProperty: 'error' });
const failure = (detail?: string) => {
  const message = 'Discovery did not prove unchanged unverified second-tenant recovery';
  return new Error(detail === undefined ? message : `${message}: ${detail}`);
};
const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Json));
type Row = typeof row.Type;
type Rows = readonly [Row, Row];
const record = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const array = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));

export const describeDiscoveryUnverifiedDrift = (before: Rows, after: Rows): string => {
  const parts: string[] = [];
  for (const i of [0, 1] as const) {
    for (const key of ['runner', 'slice', 'history', 'attempts'] as const) {
      const left = before[i][key];
      const right = after[i][key];
      if (left === right) {
        continue;
      }
      let part = `${before[i].language}.${key}`;
      if (key === 'runner' || key === 'slice') {
        const a = record(left);
        const b = record(right);
        if (Option.isSome(a) && Option.isSome(b)) {
          const keys = new Set([...Object.keys(a.value), ...Object.keys(b.value)]);
          const changed = [...keys]
            .filter((name) => {
              const x = a.value[name];
              const y = b.value[name];
              return x === undefined || y === undefined || !isDeepStrictEqual(encodeJson(x), encodeJson(y));
            })
            .toSorted();
          part += `(${changed.join(',')})`;
        }
      } else {
        const a = array(left);
        const b = array(right);
        if (Option.isSome(a) && Option.isSome(b)) {
          part += `(${a.value.length}→${b.value.length})`;
        }
      }
      parts.push(part);
    }
  }
  return parts.join('; ');
};

// The runner starts at zero. Acknowledgement removes pending requests but retains the fence receipt.
// Compare the entire ordered history, including attempts on older wakes that can acquire the seller lease.
export const discoveryUnverifiedStatement = ({ admin, requestId, second }: Input) => admin`
  select s.language_tag as language, to_jsonb(s)::text as slice, to_jsonb(r)::text as runner,
    r.recovery_epoch = 1 and r.lease_expires_at = '-infinity'::timestamptz
      and r.requested = jsonb_build_array(jsonb_build_object('kind','RECOVER_FENCE_RECEIPT',
        'requestId',${requestId}::uuid::text,'recoveryEpoch','1')) as recovered,
    s.storefront_app_id = ${second.storefrontAppId} and s.market_id = ${second.marketId}
      and s.channel = 'B2C' and s.subject_class = 'GUEST' and s.state = 'PLANNED'
      and s.serving_lane_id is null and lanes.closed as closed,
    lanes.retired, lanes.abandoned, lanes.history, wakes.attempts
  from commerce_search.projection_runners r
  join commerce_search.discovery_slices s using (tenant_id, selling_legal_entity_id)
  cross join lateral (
    select bool_and(l.state in ('RETIRED','REQUESTED') and b.status is distinct from 'RUNNING') as closed,
      bool_or(l.state = 'RETIRED' and l.lane_id::text || ':' || l.seal_revision::text || ':' ||
        l.core_active_revision::text || ':' || l.core_invalidation_revision::text = case s.language_tag
          when 'cs-CZ' then ${second.projectionRevision} when 'en-US' then ${second.englishProjectionRevision} end) as retired,
      bool_or(l.state = 'REQUESTED' and b.status = 'ABANDONED' and b.recovery_epoch = r.recovery_epoch) as abandoned,
      jsonb_agg(jsonb_build_array(l,b) order by l.lane_id,b.run_id)::text as history
    from commerce_search.slice_lanes l
    left join commerce_search.slice_runs b using (tenant_id,lane_id)
    where l.tenant_id = s.tenant_id and l.slice_id = s.slice_id
  ) lanes
  cross join lateral (
    select jsonb_agg(jsonb_build_array(m.outbox_message_id,d,a) order by m.outbox_message_id,
      d.outbox_delivery_id,a.outbox_attempt_id)::text as attempts
    from core.outbox_messages m
    left join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
      and d.consumer_module_key = 'commerce.search' and d.worker_key = 'commerce.search.run-search-projection-work'
    left join core.outbox_attempts a on a.outbox_delivery_id = d.outbox_delivery_id
    where m.tenant_id = r.tenant_id and m.producer_module_key = 'commerce.search'
      and m.topic = 'commerce.search.projection-work-requested.v1'
      and m.payload_json->>'sellingLegalEntityId' = r.selling_legal_entity_id::text
    having bool_or(m.payload_json->>'requestId' = ${requestId}::uuid::text and a.finished_at is not null)
  ) wakes
  where r.tenant_id = ${second.tenantId} and r.selling_legal_entity_id = ${second.legalEntityId}
  order by s.language_tag limit 3
`;

const snapshot = (input: Input) =>
  discoveryUnverifiedStatement(input).pipe(
    Effect.mapError(() => failure()),
    Effect.flatMap((rows) => {
      const result = decode(rows);
      if (Option.isNone(result)) {
        return Effect.fail(failure());
      }
      const [cs, en] = result.value;
      return cs.language === 'cs-CZ' &&
        en.language === 'en-US' &&
        cs.runner === en.runner &&
        cs.attempts === en.attempts
        ? Effect.succeed(result.value)
        : Effect.fail(failure());
    }),
  );

export const startDiscoveryUnverified = (input: Input): Effect.Effect<Effect.Effect<void, Error>, Error> =>
  snapshot(input).pipe(
    Effect.map((before) =>
      snapshot(input).pipe(
        Effect.flatMap((after) =>
          isDeepStrictEqual(before, after)
            ? Effect.void
            : Effect.fail(failure(describeDiscoveryUnverifiedDrift(before, after))),
        ),
      ),
    ),
  );
