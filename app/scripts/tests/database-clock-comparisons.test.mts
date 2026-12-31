import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

/**
 * A database routine that measures a caller's instant against its own clock refuses an honest caller as soon as the two
 * clocks differ. The present is named by the database, or by Core's `trustedNow`, which is never ahead of it. A
 * comparison can be spelled in too many ways to recognise, so this test recognises none: it finds the newest version of
 * every migrated routine that takes a time from its caller and also reads the clock, and each needs a reason here.
 */
const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const OWNER_GROUPS = ['packages', 'verticals', 'apps'];
const MIGRATION_DIRECTORY = /^\d{14}_/u;

/**
 * Every routine that has both times, under why the clock never refuses the caller's. A new entry needs a routine
 * that does not compare the two, or a caller that sends `trustedNow` or a time a person or supplier chose; a caller's
 * own `DateTime.now` is the defect this test exists for.
 */
const REVIEWED = {
  'a person names the end; the Action caps it on its trusted now first': [
    'commerce_customer_context.create_access_invitation',
  ],
  'a source or person names when the ICO took effect': [
    'commerce_customer_context.change_customer_profile_ico',
    'commerce_customer_context.change_organization_profile_ico',
  ],
  'Market sends its trusted now': ['commerce_customer_context.assess_market_retirement_affected_use'],
  'Pricing sends its trusted now': [
    'commerce_market_catalog.read_pricing_current_market_evidence',
    'pricing.compensate_tenant_currency_support_recovery_v1',
    'pricing.create_zero_floor_authorization_v1',
    'pricing.execute_tenant_currency_support_with_result_v1',
    'pricing.issue_tenant_currency_support_proof_v1',
    'pricing.lookup_exact_current_price_v1',
    'pricing.lookup_exact_current_prices_v1',
    'pricing.manage_zero_floor_authorization_v1',
    'pricing.read_current_commercial_fee_set_v1',
    'pricing.read_current_contractual_discount_set_v1',
    'pricing.read_current_quantity_tier_set_v1',
    'pricing.read_current_zero_floor_authorization_governance_proof_v1',
    'pricing.read_exact_price_candidate_set_v1',
    'pricing.set_tenant_currency_support_unjournaled_v1',
    'pricing.verify_commercial_fee_set_generation_v1',
    'pricing.verify_contractual_discount_set_generation_v1',
    'pricing.verify_exact_price_candidate_set_generation_v1',
    'pricing.verify_quantity_tier_set_generation_v1',
    'pricing.verify_tenant_currency_support_generation_v1',
    'pricing.verify_zero_floor_authorization_set_generation_v1',
    'pricing.zero_floor_governance_proof_matches_v1',
  ],
  'the answer says whether it covers the named time; neither is refused': [
    'commerce_market_catalog.read_market_eligibility_snapshot',
  ],
  'the approval Action sends its trusted now': ['commerce_customer_context.revalidate_purchase_approval'],
  'the approval Action sends the stored time the Order was confirmed at': [
    'commerce_customer_context.consume_purchase_approval',
  ],
  'the caller names the time to read at; the clock is stated in the answer': [
    'commerce_market_catalog.read_current_market_catalog',
  ],
  'the catalog names the effective time; the clock is stated in the answer': [
    'commerce_customer_context.assess_payment_term_entitlement_use',
  ],
  'the clock is stated in the answer': [
    'price_group_catalog.validate_compatibility',
    'pricing.lookup_exact_current_price_v2',
    'pricing.read_tenant_currency_support_v1',
  ],
  'the clock judges only the stored end of the approval': [
    'commerce_customer_context.read_order_service_approval_proof',
  ],
  'the clock judges only the stored end of the invitation': [
    'commerce_customer_context.register_invitation_claim_proof',
    'commerce_customer_context.stage_invitation_claim_proof_delivery',
  ],
  'the clock judges only the stored lease of the effect; the caller sends no time': [
    'symmy_integration.answer_symmy_owner_call',
    'symmy_integration.pin_symmy_owner_call',
  ],
  'the clock judges only the stored lease of the runner': [
    'commerce_search.commerce_search_record_group_catch_up',
    'commerce_search.commerce_search_seal_lane',
    'commerce_search.commerce_search_serve_group_unit',
  ],
  'the clock judges only times this database stored': [
    'commerce_customer_context.consume_invitation_claim_proof',
    'commerce_customer_context.read_invitation_proof_release',
    'demo_email.pending_deliveries',
    'storefront_registry.change_storefront_address',
  ],
  'the clock names the lifecycle to read': ['storefront_registry.transfer_storefront_host'],
  'the clock stamps the row': [
    'commerce_customer_context.mutate_retail_portal_binding',
    'commerce_customer_context.persist_customer_payment_terms',
    'commerce_customer_context.reserve_payment_term_retirement',
    'commerce_customer_context.resolve_profile_reconciliation',
    'commerce_customer_context.retire_reconciliation_retail_bindings',
    'commerce_customer_context.revoke_guest_session',
    'commerce_customer_context.transition_profile',
    'inventory.apply_reservation_shortage_impact_for_worker',
    'inventory.finalize_commitment_protection_for_worker',
    'inventory.finalize_reservation_create_effect_for_worker',
    'payment_term_catalog.retire_term',
  ],
  'the clock stands in when a person names no start': ['demo_email.activate_storefront_orders'],
  'the clock stands in when the caller names no time': [
    'commerce_customer_context.customer_profile_ico_state',
    'commerce_customer_context.organization_profile_ico_state',
  ],
  'the deadline of the order, checked for expiry only': ['commerce_order.guard_commit_deadline'],
  'the earlier of the two times is stated, neither is refused': [
    'storefront_registry.read_current_storefront_application',
    'storefront_registry.read_storefront_applications',
  ],
  'the earlier of the two times is used, neither is refused': [
    'commerce_customer_context.list_profile_reconciliation_blockers',
    'commerce_customer_context.verify_payment_terms_reconciliation_owner',
  ],
  'the end of the proposal, checked for expiry only': ['commerce_customer_context.create_purchase_proposal_revision'],
  'the instant of the assessment above, sent back': ['commerce_customer_context.reserve_market_retirement'],
  "the issuer computes the end from this database's own clock": ['trust.register_gateway_scope_grant'],
  'the later of the two times is used, neither is refused': [
    'price_group_catalog.retire_price_group',
    'symmy_integration.record_symmy_price_change',
  ],
  'the provider names its time; the clock stamps the row': ['communications.ingest_provider_observation'],
  'the stored end of the quotation, checked for expiry only': ['commerce_order.guard_finalization_intent_transition'],
  'the supplier names when the term takes effect': ['payment_term_catalog.accept_source_statement'],
  'the time is a paging position of stored attempts': ['commerce_customer_context.list_due_portal_enrollment_attempts'],
  'the time is a paging position of stored edges; the clock is stated in the answer': [
    'catalog.public_category_changes',
  ],
} as const;

const CLOCK =
  /\b(?:(?:clock_timestamp|statement_timestamp|transaction_timestamp|now|timeofday)\s*\(\s*\)|(?:current|local)_?timestamp\b|current_(?:date|time)\b|localtime\b)/iu;
const INSTANT = String.raw`(?:timestamptz|timestamp)\b`;
const TIME_PARAMETER = new RegExp(INSTANT, 'iu');
/** An instant read from a caller's document or text; one written in the routine itself is nobody's clock. */
const READ_INSTANT = new RegExp(
  String.raw`(?<!')\s*::\s*${INSTANT}|\bas\s+${INSTANT}[^,;()]*\)|\bto_timestamp\s*\(|\bjsonb?_(?:to|populate)_record(?:set)?\b`,
  'iu',
);
const RETURNED_INSTANT = new RegExp(String.raw`\breturns\s+${INSTANT}`, 'iu');
const CREATED = /create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+(?<name>[\w".]+)/giu;
const DROPPED = /drop\s+(?:function|procedure)\s+(?:if\s+exists\s+)?(?<name>[\w".]+)/giu;
const QUOTE = /\bas\s+(?<tag>\$\w*\$)/iu;

/**
 * Whether a routine has a caller's time and the clock at hand. One that hands the clock on as its result counts too: it
 * would be the clock under another name to whoever calls it.
 */
const holdsBothTimes = (head: string, body: string): boolean => {
  const code = body.replaceAll(/--[^\n]*/gu, '');
  const parameters = head.split(/\)\s*returns\b/iu, 1).join('');
  return (
    CLOCK.test(code) && (TIME_PARAMETER.test(parameters) || READ_INSTANT.test(code) || RETURNED_INSTANT.test(head))
  );
};

interface RoutineStatement {
  /** How many parameters a created version takes, which tells overloads apart; undefined for a drop. */
  readonly arity?: number;
  readonly at: number;
  readonly held: boolean;
  readonly name: string;
}

const named = (match: RegExpMatchArray) => (match.groups?.['name'] ?? '').replaceAll('"', '');

/** The routine statements of one migration in their order. A routine body never creates or drops another by plain text. */
const routineStatements = (migration: string): readonly RoutineStatement[] => {
  const created = [...migration.matchAll(CREATED)].map((match) => {
    const text = migration.slice(match.index + match[0].length);
    const quote = QUOTE.exec(text);
    const tag = quote?.groups?.['tag'];
    if (quote === null || tag === undefined) {
      // A body this test cannot read is not one it can pass.
      return { arity: 0, at: match.index, held: true, name: named(match) };
    }
    const head = text.slice(0, quote.index);
    const [body = ''] = text.slice(quote.index + quote[0].length).split(tag, 1);
    const [parameters = ''] = head.split(/\)\s*returns\b/iu, 1);
    return {
      arity: parameters.split(',').length,
      at: match.index,
      held: holdsBothTimes(head, body),
      name: named(match),
    };
  });
  const dropped = [...migration.matchAll(DROPPED)].map((match) => ({
    at: match.index,
    held: false,
    name: named(match),
  }));
  return [...created, ...dropped].toSorted((left, right) => left.at - right.at);
};

/** The routines whose newest version, in any overload, holds a caller's time and the clock. */
const routinesHoldingBothTimes = (migrations: readonly string[]): readonly string[] => {
  const newest = new Map<string, ReadonlyMap<number, boolean>>();
  for (const { arity, held, name } of migrations.flatMap(routineStatements)) {
    newest.set(name, arity === undefined ? new Map() : new Map([...(newest.get(name) ?? []), [arity, held]]));
  }
  return [...newest].filter(([, overloads]) => [...overloads.values()].includes(true)).map(([name]) => name);
};

const historyOf = Effect.fn('DatabaseClockComparisons.historyOf')(function* historyOf(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = (yield* fs.readDirectory(directory)).filter((name) => MIGRATION_DIRECTORY.test(name)).toSorted();
  return yield* Effect.forEach(names, (name) => fs.readFileString(`${directory}/${name}/migration.sql`), {
    concurrency: 16,
  });
});

const migrationDirectories = Effect.gen(function* migrationDirectories() {
  const fs = yield* FileSystem.FileSystem;
  const owners = yield* Effect.forEach(
    OWNER_GROUPS,
    Effect.fnUntraced(function* ownersOf(group) {
      const names = yield* fs.readDirectory(`${appRoot}${group}`);
      return names.map((name) => `${appRoot}${group}/${name}`);
    }),
    { concurrency: 3 },
  );
  const directories = yield* Effect.forEach(
    owners.flat(),
    (owner) =>
      fs.readDirectory(owner).pipe(
        Effect.map((names) => names.filter((name) => name.startsWith('drizzle')).map((name) => `${owner}/${name}`)),
        Effect.orElseSucceed((): string[] => []),
      ),
    { concurrency: 16 },
  );
  const existing = yield* Effect.forEach(directories.flat(), (path) =>
    fs.stat(path).pipe(Effect.map(({ type }) => (type === 'Directory' ? [path] : []))),
  );
  return existing.flat();
});

const routine = (body: string, parameters = 'p_at timestamptz, p_expires_at timestamptz, p_input jsonb') =>
  `CREATE OR REPLACE FUNCTION "shop"."ask"(${parameters}) RETURNS void LANGUAGE plpgsql AS $$ ${body} $$;`;

it('finds a routine with a caller time and the clock however it compares them, and only in its newest version', () => {
  for (const body of [
    'BEGIN IF p_at > statement_timestamp() THEN RETURN; END IF; END',
    'BEGIN IF p_at >= clock_timestamp() THEN RETURN; END IF; END',
    'BEGIN IF clock_timestamp() < p_at THEN RETURN; END IF; END',
    'BEGIN IF NOT (p_at <= now()) THEN RETURN; END IF; END',
    "BEGIN IF p_at - now() > interval '1 second' THEN RETURN; END IF; END",
    "DECLARE v_max timestamptz; BEGIN v_max := now() + interval '330 seconds'; IF p_expires_at > v_max THEN RETURN; END IF; END",
    'DECLARE v_now timestamptz; BEGIN SELECT clock_timestamp() INTO v_now; IF p_at > v_now THEN RETURN; END IF; END',
    'BEGIN IF p_at NOT BETWEEN CURRENT_TIMESTAMP AND p_expires_at THEN RETURN; END IF; END',
    'BEGIN IF greatest(p_at, pg_catalog.now()) = p_at THEN RETURN; END IF; END',
    'BEGIN IF extract(epoch FROM p_at) > extract(epoch FROM LOCALTIMESTAMP) THEN RETURN; END IF; END',
  ]) {
    expect(routinesHoldingBothTimes([routine(body)])).toEqual(['shop.ask']);
    expect(routinesHoldingBothTimes([routine(body), routine('BEGIN RETURN; END')])).toEqual([]);
    expect(routinesHoldingBothTimes([routine(body), 'DROP FUNCTION shop.ask(timestamptz, jsonb);'])).toEqual([]);
    // Another overload does not replace it.
    expect(routinesHoldingBothTimes([routine(body), routine('BEGIN RETURN; END', 'p_input jsonb')])).toEqual([
      'shop.ask',
    ]);
  }
});

it('finds a caller time inside a document or a text, and the clock handed on under another name', () => {
  for (const instant of [
    "(p_input->'proof'->>'observedAt')::timestamptz",
    "nullif(p_input->>'at', '')::timestamp with time zone",
    "CAST(p_input->>'at' AS timestamptz)",
    "to_timestamp((p_input->>'at')::double precision)",
    '(SELECT at FROM jsonb_to_record(p_input) AS sent(at timestamptz))',
  ]) {
    expect(
      routinesHoldingBothTimes([routine(`BEGIN IF ${instant} > now() THEN RETURN; END IF; END`, 'p_input jsonb')]),
    ).toEqual(['shop.ask']);
  }
  expect(
    routinesHoldingBothTimes([
      'CREATE FUNCTION shop.present() RETURNS timestamptz LANGUAGE sql AS $$ SELECT clock_timestamp() $$;',
    ]),
  ).toEqual(['shop.present']);
});

it('leaves a routine with only one of the two times alone', () => {
  expect(
    routinesHoldingBothTimes([
      routine('BEGIN PERFORM 1 FROM shop.lease WHERE lease_until > now(); END', 'p_id uuid'),
      routine("BEGIN PERFORM 1 FROM shop.lease WHERE at > '2020-01-01'::timestamptz AND now() > at; END", 'p_id uuid'),
    ]),
  ).toEqual([]);
  expect(routinesHoldingBothTimes([routine('BEGIN PERFORM 1 FROM shop.lease WHERE lease_until > p_at; END')])).toEqual(
    [],
  );
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'every migrated routine that holds a caller time and the clock is reviewed, and no other is listed',
    () =>
      Effect.gen(function* everyRoutine() {
        const histories = yield* Effect.forEach(yield* migrationDirectories, historyOf, { concurrency: 4 });
        expect(histories.flatMap(routinesHoldingBothTimes).toSorted()).toEqual(
          Object.values(REVIEWED).flat().toSorted(),
        );
      }),
  );
});
