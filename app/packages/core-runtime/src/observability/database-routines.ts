import { HashSet, MutableRef, Predicate } from 'effect';

/** OpenTelemetry's name for the routine a statement calls. Holds one catalog entry, never text from a statement. */
export const ROUTINE_ATTRIBUTE = 'db.stored_procedure.name';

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

/** First allowlisted call in ordinary driver SQL. Decline ambiguous syntax instead of parsing arbitrary PostgreSQL. */
export const routineOf = (text: string): string | undefined => {
  const prefix = text.slice(0, MAXIMUM_SCANNED_CHARACTERS);
  // Positional binds ($1) are safe; skip dollar quotes, escapes and comments (including nested block comments).
  if (!prefix.includes('.') || /\$(?!\d)|\\|--|\/\*/u.test(prefix)) {
    return undefined;
  }
  const sql = prefix.replaceAll(quoted, (part) => (identifier.test(part) ? part.slice(1, -1) : '?'));
  for (const match of sql.matchAll(call)) {
    const candidate = match.groups?.['routine'];
    if (candidate !== undefined && knownRoutine(candidate)) {
      return candidate;
    }
  }
  return undefined;
};
