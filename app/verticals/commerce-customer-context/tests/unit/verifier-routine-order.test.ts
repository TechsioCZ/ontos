import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

import { Array as EffectArray, Order, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { Visitor, parseSync } from 'oxc-parser';

const source = readFileSync(new URL('../../scripts/verify-db-schema.mts', import.meta.url), 'utf-8');
const parsed = parseSync('verify-db-schema.mts', source);

// Execute the verifier's private declarations without importing its database-running entrypoint.
const declaration = (name: string): string => {
  const statement = parsed.program.body.find(
    (entry) =>
      entry.type === 'VariableDeclaration' &&
      entry.declarations.some(
        (entryDeclaration) => entryDeclaration.id.type === 'Identifier' && entryDeclaration.id.name === name,
      ),
  );
  if (statement === undefined) {
    throw new Error(`Missing verifier declaration: ${name}`);
  }
  return source.slice(statement.start, statement.end);
};

const executable = stripTypeScriptTypes(
  [declaration('EXPECTED_RUNTIME_ROUTINES'), declaration('EXPECTED_TRIGGER_NAMES'), declaration('sameStrings')].join(
    '\n',
  ),
);
const executeDeclarations = (expression: string): string =>
  execFileSync(
    process.execPath,
    ['--input-type=module', '--eval', `${executable}\nprocess.stdout.write(JSON.stringify(${expression}));`],
    { encoding: 'utf-8' },
  );
const expected = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
  JSON.parse(executeDeclarations('EXPECTED_RUNTIME_ROUTINES')),
);
const compare = (actual: readonly string[]): boolean =>
  Schema.decodeUnknownSync(Schema.Boolean)(
    JSON.parse(executeDeclarations(`sameStrings(${JSON.stringify(actual)}, EXPECTED_RUNTIME_ROUTINES)`)),
  );
const sqlOrdered = EffectArray.sort(expected, Order.String);

it('accepts the complete SQL-ordered runtime routine set through the verifier comparator', () => {
  expect(parsed.errors).toEqual([]);
  expect(new Set(expected).size).toBe(expected.length);
  expect(expected).toContain('apply_customer_group_membership_source');
  expect(expected).toContain('lock_profile_ico_correlation');
  expect(expected).toContain('recover_market_retirement_reservation');
  expect(expected).toContain('read_customer_group_membership_source_receipt');
  expect(compare(sqlOrdered)).toBe(true);
});

it('rejects missing, duplicate, unexpected, and substituted runtime routines', () => {
  expect(compare(sqlOrdered.slice(1))).toBe(false);
  expect(compare(sqlOrdered.filter((routine) => routine !== 'lock_profile_ico_correlation'))).toBe(false);
  const [, duplicate] = sqlOrdered;
  assert.isDefined(duplicate);
  expect(compare(EffectArray.sort([duplicate, ...sqlOrdered.slice(1)], Order.String))).toBe(false);
  expect(compare(EffectArray.sort([...sqlOrdered, 'unexpected_runtime_routine'], Order.String))).toBe(false);
  expect(compare(EffectArray.sort(['wrong_runtime_routine', ...sqlOrdered.slice(1)], Order.String))).toBe(false);
});

const expectedTriggers = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
  JSON.parse(executeDeclarations('EXPECTED_TRIGGER_NAMES')),
);
const compareTriggers = (actual: readonly string[]): boolean =>
  Schema.decodeUnknownSync(Schema.Boolean)(
    JSON.parse(executeDeclarations(`sameStrings(${JSON.stringify(actual)}, EXPECTED_TRIGGER_NAMES)`)),
  );

it('requires 50 distinct native Commerce triggers in catalog order', () => {
  expect(expectedTriggers).toHaveLength(50);
  expect(expectedTriggers).toContain('ccc_consent_receipts_append_only');
  expect(expectedTriggers).toContain('ccc_purchase_candidate_evidence_append_only');
  expect(new Set(expectedTriggers).size).toBe(expectedTriggers.length);
  expect(expectedTriggers).toEqual(EffectArray.sort(expectedTriggers, Order.String));
  expect(expectedTriggers).not.toContain('symmy_demo_group_membership_route');
  expect(compareTriggers(expectedTriggers)).toBe(true);
});

it('rejects missing, duplicate, unexpected and substituted native triggers', () => {
  for (const trigger of expectedTriggers) {
    expect(compareTriggers(expectedTriggers.filter((name) => name !== trigger))).toBe(false);
    expect(compareTriggers(EffectArray.sort([...expectedTriggers, trigger], Order.String))).toBe(false);
  }
  for (const extra of ['another_demo_trigger', 'symmy_demo_group_membership_route']) {
    // An extra hook with the right name but the wrong table/function is not a validated foreign OID.
    expect(compareTriggers(EffectArray.sort([...expectedTriggers, extra], Order.String))).toBe(false);
    expect(compareTriggers(EffectArray.sort([extra, ...expectedTriggers.slice(1)], Order.String))).toBe(false);
  }
});

const symmySource = readFileSync(
  new URL('../../../symmy-integration/scripts/verify-db-schema.mts', import.meta.url),
  'utf-8',
);
const symmyParsed = parseSync('symmy-verify-db-schema.mts', symmySource);
const symmyHookDeclaration = symmyParsed.program.body.find(
  (entry) =>
    entry.type === 'VariableDeclaration' &&
    entry.declarations.some((item) => item.id.type === 'Identifier' && item.id.name === 'verifyDemoMembershipTrigger'),
);
const symmyErrorDeclaration = symmyParsed.program.body.find(
  (entry) => entry.type === 'ClassDeclaration' && entry.id?.name === 'SymmySchemaVerificationError',
);

it('accepts the installed safe hook and rejects missing, misbound or disabled hook catalog results', () => {
  if (symmyHookDeclaration === undefined || symmyErrorDeclaration === undefined) {
    throw new Error('Missing mandatory Symmy hook verification');
  }
  const declarations = stripTypeScriptTypes(
    [
      symmySource.slice(symmyErrorDeclaration.start, symmyErrorDeclaration.end),
      symmySource.slice(symmyHookDeclaration.start, symmyHookDeclaration.end),
    ].join('\n'),
  );
  // PostgreSQL EXISTS rejects absent hooks and definitions that do not match the installed ordinary trigger.
  const results = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import { Effect, Schema } from 'effect';
    ${declarations}
    const cases = [
      [{ demo_membership_trigger_safe: true }],
      [{ demo_membership_trigger_safe: false }],
      [],
    ];
    const results = await Promise.all(cases.map(rows => Effect.runPromise(
      verifyDemoMembershipTrigger(() => Effect.succeed(rows)).pipe(
        Effect.match({ onFailure: () => false, onSuccess: () => true }),
      ),
    )));
    process.stdout.write(JSON.stringify(results));
  `,
    ],
    { encoding: 'utf-8' },
  );
  expect(JSON.parse(results)).toEqual([true, false, false]);
});

it('bounds and redacts both payment-term child diagnostic streams before logging failures', () => {
  for (const name of ['payment-term-legacy-intent-postgres', 'payment-term-finite-cancellation-postgres']) {
    const fixtureSource = readFileSync(new URL(`../integration/${name}.test.ts`, import.meta.url), 'utf-8');
    const helpers = new Map<string, string>();
    new Visitor({
      VariableDeclaration(statement) {
        for (const { id } of statement.declarations) {
          if (
            id.type === 'Identifier' &&
            (id.name === 'collectOutput' || id.name === 'redactOutput') &&
            !helpers.has(id.name)
          ) {
            helpers.set(id.name, fixtureSource.slice(statement.start, statement.end));
          }
        }
      },
    }).visit(parseSync(`${name}.test.ts`, fixtureSource).program);
    const declarations = stripTypeScriptTypes([...helpers.values()].join('\n'));
    const result = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
      import { Effect, Stream } from 'effect';
      const connections = {
        admin: { connectionString: 'postgres://admin:admin-secret@db.invalid/test' },
        runtime: { connectionString: 'postgresql://runtime:runtime-secret@db.invalid/test' },
      };
      ${declarations}
      const url = connections.admin.connectionString;
      const collected = await Effect.runPromise(Stream.make(
        'Verifier rejected inventory: ' + url.slice(0, 15),
        url.slice(15) + ' ' + connections.runtime.connectionString + ' ',
        'postgresql://another:another-secret@db.invalid/test ' + 'x'.repeat(20_000),
      ).pipe(collectOutput));
      const output = redactOutput(collected);
      process.stdout.write(JSON.stringify({
        boundedCollection: collected.length === 16_384,
        boundedOutput: output.length <= 8192,
        retainsDiagnosis: output.startsWith('Verifier rejected inventory: [REDACTED_DATABASE_URL]'),
        redacted: !/postgres|secret|db[.]invalid/u.test(output),
      }));
    `,
      ],
      { encoding: 'utf-8' },
    );
    expect(JSON.parse(result)).toEqual({
      boundedCollection: true,
      boundedOutput: true,
      redacted: true,
      retainsDiagnosis: true,
    });
  }
});
