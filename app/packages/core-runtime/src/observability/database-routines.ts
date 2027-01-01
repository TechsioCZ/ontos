import { HashSet, MutableRef, Predicate, Schema } from 'effect';

/** OpenTelemetry's name for the routine a statement calls. Holds one catalog entry, never text from a statement. */
export const ROUTINE_ATTRIBUTE = 'db.stored_procedure.name';
/** The leading verb of a statement. `db.operation.name` stays the driver's own key for transaction controls. */
export const OPERATION_ATTRIBUTE = 'ontos.db.operation';
/** What a statement or a transaction control is for. */
export const PHASE_ATTRIBUTE = 'ontos.db.phase';
/** Whether the native connection wait ended at a pool checkout or at the connection its transaction already held. */
export const CONNECTION_ATTRIBUTE = 'ontos.db.connection';

/**
 * Routines called from inline SQL. `defineScopedRoutine` adds the ones an owner declares. The scope helpers row
 * policies use (`trust.current_tenant_id`) and per-value text helpers are left out: they would hide the routine
 * that does the work.
 */
const routines = MutableRef.make(
  HashSet.fromIterable([
    'catalog.search_source_basis',
    'catalog.search_source_next_boundary',
    'channel_publication.find_public_document',
    'channel_publication.public_revision_admissible',
    'channel_publication.read_public_document_chunk',
    'commerce_market_catalog.list_markets',
    'contacts.sweep_expired_gateway_assertion_redemptions',
    'core.carry_over_outbox_completion_debt',
    'core.lapsed_access_fence_tenants',
    'core.search_structured_candidates',
    'core.search_structured_segment_candidates',
    'core.search_structured_typo_lookup',
    'demo_email.activate_storefront_orders',
    'demo_email.pending_deliveries',
    'demo_email.storefront_orders',
    'demo_merchandise.record_tax_classification_live',
    'demo_merchandise.storefront_search_text',
    'demo_merchandise.storefront_technical_text',
    'party.issue_ico_correlation_witness',
    'party.observe_ico_correlation_coverage',
    'payment.list_due_gateway_reconciliation',
    'payment.purge_expired_payer_contacts',
    'pricing.assess_external_price_source_authority_v1',
    'pricing.read_tenant_currency_support_v1',
    'symmy_integration.pin_symmy_fixture_plan',
    'trust.auth_binding_issuing_legal_entity',
    'trust.cancel_source_execution_fence',
    'trust.establish_gateway_scope',
    'trust.lock_access_scope_fence',
    'trust.lock_source_execution_fence',
    'trust.register_gateway_scope_grant',
    'trust.registered_workload_delivery_is_active',
    'trust.source_effect_outcome',
  ]),
);
const MAXIMUM_ROUTINES = 2048;
const MAXIMUM_SCANNED_CHARACTERS = 32_768;

/** Call only from a static routine declaration. Neither a statement nor an OTLP record can add an entry. */
export const registerRoutine = (schema: string, name: string) => {
  if (routines.pipe(MutableRef.get, HashSet.size) < MAXIMUM_ROUTINES) {
    MutableRef.update(routines, HashSet.add(`${schema}.${name}`));
  }
};

export const knownRoutine = (value: string | number | boolean) =>
  Predicate.isString(value) && HashSet.has(MutableRef.get(routines), value);

// Drizzle quotes scoped identifiers. Keep only complete simple identifiers, never the contents of a string.
const quoted = /'[^']*(?:'|$)|"[^"]*(?:"|$)/gu;
const identifier = /^"[a-z]\w{0,62}"$/u;
const call = /(?<![\w$.])(?<routine>[a-z]\w{0,62}\.[a-z]\w{0,62})\s*\(/gu;

/** What a statement is for. A lock phase names a statement that asks for a lock; it does not prove that it waited. */
export const STATEMENT_PHASES = [
  'scope',
  'scope_lock',
  'advisory_lock',
  'row_lock',
  'routine_lock',
  'authorization',
  'invocation',
  'evidence',
  'snapshot',
  'routine',
  'state_read',
  'state_write',
] as const;
type StatementPhase = (typeof STATEMENT_PHASES)[number];

export const STATEMENT_OPERATIONS = ['select', 'insert', 'update', 'delete', 'with'] as const;
type StatementOperation = (typeof STATEMENT_OPERATIONS)[number];
const isOperation = Schema.is(Schema.Literals(STATEMENT_OPERATIONS));

/** Fixed labels only. A field is absent when the statement does not show it unambiguously. */
export interface StatementLabels {
  readonly operation?: StatementOperation | undefined;
  readonly phase?: StatementPhase | undefined;
  readonly routine?: string | undefined;
}

// The two transaction-local settings row policies read. No other string literal survives.
const scopeSettings = new Set(["'ontos.tenant_id'", "'ontos.legal_entity_id'"]);
const installsScope = /(?<![\w$.])set_config\s*\(\s*ontos_scope\b/iu;
const readsGrantedScope = /(?<![\w$.])trust\.current_tenant_id\s*\(/iu;
const advisoryLock = /(?<![\w$.])(?:pg_catalog\.)?pg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\s*\(/iu;
const rowLock = /\bfor\s+(?:(?:no\s+key\s+)?update|(?:key\s+)?share)\b/iu;
const verb = /^\s*(?<verb>[a-z]+)\b/iu;
const writeTarget = /^\s*(?:insert\s+into|update(?:\s+only)?|delete\s+from(?:\s+only)?)\s+(?<target>[\w.?]+)/iu;
const nestedChange = /\b(?:insert\s+into|delete\s+from)\b/iu;
const nestedUpdate = /\bupdate\s+(?:only\s+)?[\w.?]+(?:\s+(?:as\s+)?\w+)?\s+set\b/iu;
const source = /(?<!\bdistinct\s)\bfrom\s+(?:only\s+)?(?<relation>[\w.?]+)(?<call>\s*\()?/iu;
// A storefront quote reads its whole basis in one statement, which it names with this static alias.
const quoteSnapshot = /\bfrom\s+\(\)\s+as\s+quote_snapshot\b/iu;

const tablePhases = new Map<string, StatementPhase>([
  ['core.access_decision_logs', 'evidence'],
  ['core.access_write_provenance', 'evidence'],
  ['core.action_invocations', 'invocation'],
  ['core.audit_events', 'evidence'],
  ['core.data_access_events', 'evidence'],
  ['core.evidence_references', 'evidence'],
  ['core.oauth_connection_grants', 'authorization'],
  ['core.principal_auth_bindings', 'authorization'],
  ['core.principal_company_memberships', 'authorization'],
  ['core.principals', 'authorization'],
  ['core.tenant_module_states', 'authorization'],
]);

const tablePhase = (table: string | undefined): StatementPhase | undefined => {
  if (table === undefined) {
    return undefined;
  }
  return tablePhases.get(table) ?? (table.startsWith('core.access_') ? 'authorization' : undefined);
};

const routinePhase = (routine: string): StatementPhase => {
  if (routine === 'trust.establish_gateway_scope' || routine === 'trust.register_gateway_scope_grant') {
    return 'scope';
  }
  if (routine.includes('.lock_')) {
    return 'routine_lock';
  }
  if (/_evidence(?:_|$)/u.test(routine)) {
    return 'evidence';
  }
  return /\.(?:load|read)_\w+_snapshot$/u.test(routine) ? 'snapshot' : 'routine';
};

/** The statement with every parenthesised part emptied, or nothing when its parentheses do not pair up. */
const outline = (sql: string): string | undefined => {
  let depth = 0;
  let start = 0;
  let result = '';
  for (const { 0: parenthesis, index } of sql.matchAll(/[()]/gu)) {
    if (parenthesis === '(') {
      if (depth === 0) {
        result += `${sql.slice(start, index)}()`;
      }
      depth += 1;
    } else {
      depth -= 1;
      if (depth < 0) {
        return undefined;
      }
      start = index + 1;
    }
  }
  return depth === 0 ? result + sql.slice(start) : undefined;
};

const selectPhase = (sql: string): StatementPhase | undefined => {
  const top = outline(sql);
  if (top === undefined) {
    return undefined;
  }
  if (quoteSnapshot.test(top)) {
    return 'snapshot';
  }
  const outer = source.exec(top)?.groups;
  if (outer === undefined) {
    if (readsGrantedScope.test(sql)) {
      return 'scope';
    }
    // `select exists (select … from owner.table)`: only a qualified table proves a read.
    const inner = source.exec(sql)?.groups;
    const relation = inner?.['relation'];
    return relation?.includes('.') === true && inner?.['call'] === undefined
      ? (tablePhase(relation) ?? 'state_read')
      : undefined;
  }
  const { call: invoked, relation } = outer;
  // A routine nobody registered may do anything, so it is not called a read.
  return relation?.includes('.') === true && invoked !== undefined ? undefined : (tablePhase(relation) ?? 'state_read');
};

const phaseOf = (
  sql: string,
  operation: StatementOperation,
  routine: string | undefined,
): StatementPhase | undefined => {
  const named = routine === undefined ? undefined : routinePhase(routine);
  const scope = named === 'scope' || installsScope.test(sql);
  if (advisoryLock.test(sql)) {
    return scope ? 'scope_lock' : 'advisory_lock';
  }
  if (scope) {
    return 'scope';
  }
  if (rowLock.test(sql)) {
    return 'row_lock';
  }
  if (named !== undefined) {
    return named;
  }
  if (operation === 'select') {
    return selectPhase(sql);
  }
  if (operation === 'with') {
    return nestedChange.test(sql) || nestedUpdate.test(sql) ? 'state_write' : 'state_read';
  }
  const target = writeTarget.exec(sql)?.groups?.['target'];
  return target === undefined ? undefined : (tablePhase(target) ?? 'state_write');
};

/**
 * Labels for ordinary driver SQL: its verb, its phase and the first allowlisted routine it calls. Every label comes
 * from a closed vocabulary. Decline ambiguous syntax instead of parsing arbitrary PostgreSQL.
 */
export const describeStatement = (text: string): StatementLabels => {
  const prefix = text.slice(0, MAXIMUM_SCANNED_CHARACTERS);
  // Positional binds ($1) are safe, even one the scan limit cuts off. Skip dollar quotes, escapes and comments
  // (including nested block comments).
  if (/\$(?!\d|$)|\\|--|\/\*/u.test(prefix)) {
    return {};
  }
  const sql = prefix.replaceAll(quoted, (part) => {
    if (scopeSettings.has(part)) {
      return 'ontos_scope';
    }
    return identifier.test(part) ? part.slice(1, -1) : '?';
  });
  let routine: string | undefined;
  for (const match of sql.matchAll(call)) {
    const candidate = match.groups?.['routine'];
    if (candidate !== undefined && knownRoutine(candidate)) {
      routine = candidate;
      break;
    }
  }
  const operation = verb.exec(sql)?.groups?.['verb']?.toLowerCase();
  // A batch joins its statements, so neither a verb nor a phase describes all of it.
  if (!isOperation(operation) || /;\s*\S/u.test(sql)) {
    return { routine };
  }
  // The unread end of a long statement can hold its lock clause. A long insert is a list of rows.
  const complete = text.length <= MAXIMUM_SCANNED_CHARACTERS || operation === 'insert';
  return { operation, phase: complete ? phaseOf(sql, operation, routine) : undefined, routine };
};
