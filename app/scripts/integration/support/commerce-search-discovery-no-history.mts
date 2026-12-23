import { Effect } from 'effect';
import type { Statement } from 'effect/sql';

interface Input {
  readonly admin: Statement.Constructor;
  readonly clientId: string;
  readonly tenantId: string;
}

interface Snapshot {
  readonly bindings: number;
  readonly control: boolean | null;
  readonly storefront: boolean | null;
  readonly unsafe: boolean | null;
}

// ADR-0034: Search writes neither the read nor its call rows. Other owners still audit their own
// operations. The fresh OAuth grant must actually add a Registry binding read for this client.
export const discoveryNoHistoryStatement = ({ admin, clientId, tenantId }: Input) => admin<Snapshot>`
  with events as (
    select serving_module_key, evidence_policy_key, legal_entity_id, outcome, outcome_stage, outcome_code, result_count,
      evidence_capture_mode = 'metadata_only' and query_hash is null
      and result_fingerprint_hash is null and result_fingerprint_schema is null
      and evidence_payload_json is null and redaction_profile is null as safe,
      principal_id = ${clientId} as client
    from core.data_access_events where tenant_id = ${tenantId}
  )
  select count(*) filter (where client and safe and serving_module_key = 'commerce.storefront-registry'
      and evidence_policy_key = 'commerce.storefront-registry.api.resolve-storefront-client-binding.evidence.v1'
      and legal_entity_id is null and outcome = 'allowed' and outcome_stage = 'evidence'
      and outcome_code = 'read_allowed' and result_count = 1)::int as bindings,
    bool_or(safe and serving_module_key = 'commerce.search'
      and evidence_policy_key = 'commerce.search.api.search-projection-status.evidence.v1'
      and outcome = 'allowed' and outcome_stage = 'evidence' and outcome_code = 'read_allowed'
      and result_count = 2) as control,
    bool_or(starts_with(evidence_policy_key, 'commerce.search.api.storefront-')
      or (client and serving_module_key = 'commerce.search')) as storefront,
    bool_or(client and not safe) as unsafe
  from events
`;

const invalid = () => new Error('D26 Guest: expected status and client admission evidence without Search history');

export const discoveryHistorySnapshot = (rows: readonly Snapshot[], before?: number) => {
  const [row] = rows;
  return rows.length === 1 &&
    row?.control === true &&
    row.storefront === false &&
    row.unsafe === false &&
    Number.isSafeInteger(row.bindings) &&
    row.bindings > (before ?? 0)
    ? Effect.succeed(row.bindings)
    : Effect.fail(invalid());
};

export const startDiscoveryNoHistory = (input: Input): Effect.Effect<Effect.Effect<void, Error>, Error> => {
  const observe = (before?: number) =>
    Effect.suspend(() => discoveryNoHistoryStatement(input)).pipe(
      Effect.flatMap((rows) => discoveryHistorySnapshot(rows, before)),
      Effect.withTracerEnabled(false),
      Effect.catchCause(() => Effect.fail(invalid())),
    );
  return Effect.map(observe(), (before) => Effect.asVoid(observe(before)));
};
