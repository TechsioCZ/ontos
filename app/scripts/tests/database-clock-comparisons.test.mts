import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

/**
 * A database routine that refuses a caller's instant ahead of its own clock refuses an honest caller too, as soon as
 * the caller's clock runs milliseconds ahead. The present is named by the database, or by Core's `trustedNow`, which is
 * never ahead of it. The same holds for an end the caller computed from its own clock: a routine that bounds how far
 * ahead it may lie refuses it once that clock runs ahead by the margin. This test reads the current version of every migrated routine and finds each such comparison.
 */
const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const OWNER_GROUPS = ['packages', 'verticals', 'apps'];
const MIGRATION_DIRECTORY = /^\d{14}_/u;

/**
 * Comparisons that stay, each with who names the instant. A new entry needs a caller that sends `trustedNow` or a time
 * a person or supplier chose; a caller's own `DateTime.now` is the defect this test exists for.
 */
const REVIEWED = {
  'commerce_customer_context.assess_market_retirement_affected_use': 'Market sends its trusted now',
  'commerce_customer_context.change_customer_profile_ico': 'a source or person names when the ICO took effect',
  'commerce_customer_context.change_organization_profile_ico': 'a source or person names when the ICO took effect',
  'commerce_customer_context.consume_purchase_approval': 'the approval Action sends its trusted now',
  'commerce_customer_context.reserve_market_retirement': 'the instant of the assessment above, sent back',
  'commerce_customer_context.revalidate_purchase_approval': 'the approval Action sends its trusted now',
  'commerce_market_catalog.read_pricing_current_market_evidence': 'Pricing names the instant',
  'payment_term_catalog.accept_source_statement': 'the supplier names when the term takes effect',
  'pricing.compensate_tenant_currency_support_recovery_v1': 'Pricing',
  'pricing.create_zero_floor_authorization_v1': 'Pricing',
  'pricing.execute_tenant_currency_support_with_result_v1': 'Pricing',
  'pricing.issue_tenant_currency_support_proof_v1': 'Pricing sends its trusted now',
  'pricing.lookup_exact_current_price_v1': 'Pricing',
  'pricing.manage_zero_floor_authorization_v1': 'Pricing',
  'pricing.read_current_commercial_fee_set_v1': 'Pricing',
  'pricing.read_current_zero_floor_authorization_governance_proof_v1': 'Pricing',
  'pricing.read_exact_price_candidate_set_v1': 'Pricing',
  'pricing.set_tenant_currency_support_unjournaled_v1': 'Pricing',
  'trust.register_gateway_scope_grant': "the issuer computes the end from this database's own clock",
} as const;

const CLOCK = String.raw`(?:pg_catalog\.)?(?:(?:clock_timestamp|statement_timestamp|transaction_timestamp|now)\s*\(\s*\)|current_timestamp)`;
const INSTANT = String.raw`timestamp(?:tz| with time zone)`;
/** `(p_input->'a'->>'b')::timestamptz`, also through `nullif(…, '')`: an instant read from a caller's document. */
const DOCUMENT_INSTANT = String.raw`(?:nullif\s*)?\(\s*\w+(?:\s*->>?\s*'\w+')*\s*->>\s*'\w+'\s*(?:,\s*''\s*)?\)\s*::\s*${INSTANT}`;
/** The end of a validity still lies ahead when it is good, so comparing one with the clock is the expiry check. */
const VALIDITY_END = /until|expir|boundary|deadline|lease|through|ends?_?at$|_to$|To$/iu;
const CREATED = /create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+(?<name>[\w".]+)/giu;
const DROPPED = /drop\s+(?:function|procedure)\s+(?:if\s+exists\s+)?(?<name>[\w".]+)/giu;
const QUOTE = /\bas\s+(?<tag>\$\w*\$)/iu;

const namesOf = (source: string, pattern: string) =>
  [...source.matchAll(new RegExp(pattern, 'giu'))].flatMap((match) => match.slice(1, 2));

const word = (name: string) => String.raw`\b${name}\b`;

/**
 * The caller's instants this routine refuses for lying too far ahead of its clock: any one ahead of the clock itself,
 * other than an end of validity, and any one, an end of validity included, ahead of the clock by more than a margin.
 */
const refusedAheadOfClock = (head: string, body: string): readonly string[] => {
  const code = body.replaceAll(/--[^\n]*/gu, '');
  const assigned = (value: string) => [
    ...namesOf(code, String.raw`\b(\w+)\s+${INSTANT}\s*(?::=|default)\s*${value}\s*;`),
    ...namesOf(code, String.raw`\b(\w+)\s*:=\s*${value}\s*;`),
  ];
  const parameters = head.split(/\)\s*returns\b/iu, 1).join('');
  const clock = `(?:${[CLOCK, ...assigned(CLOCK).map(word)].join('|')})`;
  const caller = `(?:${[
    DOCUMENT_INSTANT,
    ...namesOf(parameters, String.raw`\b(\w+)\s+${INSTANT}`).map(word),
    ...assigned(DOCUMENT_INSTANT).map(word),
  ].join('|')})`;
  const beyondMargin = [
    ...namesOf(code, String.raw`(${caller})\s*>=?\s*\(?\s*${clock}\s*\+`),
    ...namesOf(
      code,
      String.raw`${clock}\s*\+\s*(?:interval\s*'[^']*'|make_interval\([^)]*\)|\w+)\s*\)?\s*<=?\s*(${caller})`,
    ),
  ];
  const ahead = [
    ...namesOf(code, String.raw`(${caller})\s*>\s*${clock}(?!\s*[+-])`),
    ...namesOf(code, String.raw`${clock}\s*<\s*(${caller})`),
  ].filter(
    (instant) => !VALIDITY_END.test(/'(?<field>\w+)'\s*(?:,\s*''\s*)?\)/u.exec(instant)?.groups?.['field'] ?? instant),
  );
  return [...beyondMargin, ...ahead];
};

interface RoutineStatement {
  readonly at: number;
  readonly name: string;
  /** False for a drop. */
  readonly refuses: boolean;
}

const named = (match: RegExpMatchArray) => (match.groups?.['name'] ?? '').replaceAll('"', '');

/** The routine statements of one migration in their order. A routine body never creates or drops another by plain text. */
const routineStatements = (migration: string): readonly RoutineStatement[] => {
  const created = [...migration.matchAll(CREATED)].map((match) => {
    const text = migration.slice(match.index + match[0].length);
    const quote = QUOTE.exec(text);
    const tag = quote?.groups?.['tag'];
    if (quote === null || tag === undefined) {
      return { at: match.index, name: named(match), refuses: false };
    }
    const [body = ''] = text.slice(quote.index + quote[0].length).split(tag, 1);
    return {
      at: match.index,
      name: named(match),
      refuses: refusedAheadOfClock(text.slice(0, quote.index), body).length > 0,
    };
  });
  const dropped = [...migration.matchAll(DROPPED)].map((match) => ({
    at: match.index,
    name: named(match),
    refuses: false,
  }));
  return [...created, ...dropped].toSorted((left, right) => left.at - right.at);
};

/** The routines whose newest version in this migration history refuses a caller's instant ahead of the clock. */
const routinesRefusingAhead = (migrations: readonly string[]): readonly string[] => {
  const newest = new Map(migrations.flatMap(routineStatements).map(({ name, refuses }) => [name, refuses]));
  return [...newest].filter(([, refuses]) => refuses).map(([name]) => name);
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

const routine = (body: string) =>
  `CREATE OR REPLACE FUNCTION "shop"."ask"(p_at timestamptz, p_expires_at timestamptz, p_input jsonb) RETURNS void LANGUAGE plpgsql AS $$ ${body} $$;`;

it('finds a caller instant refused ahead of the database clock, in every spelling and only in the newest version', () => {
  for (const body of [
    'BEGIN IF p_at > statement_timestamp() THEN RETURN; END IF; END',
    'BEGIN IF clock_timestamp() < p_at THEN RETURN; END IF; END',
    'DECLARE v_now timestamptz := pg_catalog.now(); BEGIN IF p_at > v_now THEN RETURN; END IF; END',
    "BEGIN IF (p_input->'proof'->>'observedAt')::timestamptz > now() THEN RETURN; END IF; END",
    "DECLARE v_at timestamptz; BEGIN v_at := nullif(p_input->>'at', '')::timestamptz; IF v_at > now() THEN RETURN; END IF; END",
    // An end of validity the caller took from its own clock, held to a margin of this one.
    "BEGIN IF p_at > now() + interval '7 days' THEN RETURN; END IF; END",
    "DECLARE v_now timestamptz := clock_timestamp(); BEGIN IF p_expires_at <= v_now OR p_expires_at > v_now + interval '330 seconds' THEN RETURN; END IF; END",
    "BEGIN IF (p_input->>'validUntil')::timestamptz > (now() + make_interval(secs => 30)) THEN RETURN; END IF; END",
    "BEGIN IF now() + interval '1 day' < p_expires_at THEN RETURN; END IF; END",
  ]) {
    expect(routinesRefusingAhead([routine(body)])).toEqual(['shop.ask']);
    expect(routinesRefusingAhead([routine(body), routine('BEGIN RETURN; END')])).toEqual([]);
    expect(routinesRefusingAhead([routine(body), 'DROP FUNCTION shop.ask(timestamptz, jsonb);'])).toEqual([]);
  }
});

it('leaves expiry checks and comparisons between two database times alone', () => {
  for (const body of [
    "BEGIN IF (p_input->>'validUntil')::timestamptz > now() THEN RETURN; END IF; END",
    'BEGIN IF p_at <= now() THEN RETURN; END IF; END',
    'BEGIN PERFORM 1 FROM shop.lease WHERE lease_until > now(); END',
  ]) {
    expect(routinesRefusingAhead([routine(body)])).toEqual([]);
  }
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('no migrated routine compares a caller clock with the database clock unreviewed', () =>
    Effect.gen(function* everyRoutine() {
      const histories = yield* Effect.forEach(yield* migrationDirectories, historyOf, { concurrency: 4 });
      const found = histories.flatMap(routinesRefusingAhead);
      expect(found).toContain('commerce_customer_context.assess_market_retirement_affected_use');
      expect(found.filter((name) => !Object.hasOwn(REVIEWED, name))).toEqual([]);
    }),
  );
});
