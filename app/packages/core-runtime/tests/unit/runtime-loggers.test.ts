import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Cause, Effect, Logger, Option, References, Schema } from 'effect';
import { SqlError, UniqueViolation } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { redactDiagnosticCause, redactingLogger } from '../../src/observability/runtime-loggers.ts';

class OwnerRefused extends Schema.TaggedError<OwnerRefused>()('OwnerRefused', {
  code: Schema.String,
  reason: Schema.String,
}) {}

const printed = <Failure>(cause: Cause.Cause<Failure>) => cause.pipe(redactDiagnosticCause, Cause.pretty);

it.effect('keeps the type, identifiers, frames and wrapped failures of a cause and none of their content', () =>
  Effect.sync(() => {
    const driver = Object.assign(new Error('Key (email)=(jana@example.test) already exists.'), {
      code: '23505',
      constraint: 'accounts_email_unique',
      detail: 'Key (email)=(jana@example.test) already exists.',
      name: 'error',
      table: 'accounts',
    });
    const query = new EffectDrizzleQueryError({
      cause: new SqlError({ reason: new UniqueViolation({ cause: driver, constraint: 'accounts_email_unique' }) }),
      params: ['jana@example.test'],
      query: 'insert into accounts (email) values ($1)',
    });
    const text = printed(Cause.die(new Error('Account jana@example.test was not saved', { cause: query })));

    expect(text).toMatch(/^Error: $/mu);
    expect(text).toContain('Failed query: insert into accounts (email) values ($1)');
    expect(text).toContain('UniqueViolation');
    expect(text).toContain('code=23505 constraint=accounts_email_unique table=accounts');
    expect(text).toMatch(/at .*runtime-loggers\.test\.ts:\d+:\d+/u);
    expect(text).not.toContain('jana');
  }),
);

it.effect('writes nothing of a thrown value, a typed failure text or a value in place of an identifier', () =>
  Effect.sync(() => {
    const thrown = printed(Cause.die('token sk_live_secret'));
    expect(thrown).toContain('Defect: a thrown value that is not an object');
    expect(thrown).not.toContain('secret');

    const typed = new OwnerRefused({ code: 'owner_refused', reason: 'Jana Nováková, Dlouhá 1' }).pipe(
      Cause.fail,
      printed,
    );
    expect(typed).toContain('OwnerRefused: code=owner_refused');
    expect(typed).not.toContain('Jana');

    const smuggled = printed(Cause.die({ _tag: 'jana@example.test', code: 'Bearer abc.def', password: 'hunter2' }));
    expect(smuggled).not.toMatch(/jana|Bearer|hunter2/u);

    expect(redactDiagnosticCause(Cause.interrupt(7)).reasons).toEqual(Cause.interrupt(7).reasons);
  }),
);

it.effect('redacts the cause and any failure a log call is given, and keeps its authored text', () =>
  Effect.gen(function* loggedFailures() {
    const lines: string[] = [];
    const capture = Logger.make((options) => {
      lines.push(JSON.stringify(Logger.formatStructured.log(options)));
    });
    const failure = new OwnerRefused({ code: 'owner_refused', reason: 'Jana Nováková' });
    // A field a failure did not state, as a routine failure record can hold.
    const unstated = Option.getOrUndefined(Option.none<string>());

    yield* Effect.logError('Unexpected owner failure', Cause.die(failure)).pipe(
      Effect.andThen(
        Effect.logError('Owner failure value', failure, {
          failures: [{ code: 'listed_code', constraint: unstated }],
        }),
      ),
      Effect.provideService(Logger.CurrentLoggers, new Set([redactingLogger(capture)])),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
    );

    const transcript = lines.join('\n');
    expect(transcript).toContain('Unexpected owner failure');
    expect(transcript).toContain('Owner failure value');
    expect(transcript).toContain('owner_refused');
    expect(transcript).toContain('listed_code');
    expect(transcript).not.toContain('Jana');
  }),
);
