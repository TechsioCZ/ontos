import { redactingLogger } from '@app/storefront-foundation/bff';
import { OwnerIndeterminateError } from '@app/storefront-foundation/resolution';
import { Cause, Console, Effect, Fiber, Logger, LogLevel, Redacted, References, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { uuid, detail, disclosed, open, productTarget } from './support/routing-fixtures.ts';
import { canonicalRow, world } from './support/url-world.ts';

const product = productTarget(10);
const productPath = '/cs/produkt/aku-vrtacka';
const productRow = canonicalRow({ path: productPath, target: product });
const shown = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;
const hidden = Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const);

interface Logged {
  readonly cause: Cause.Cause<unknown>;
  readonly level: LogLevel.LogLevel;
  readonly message: unknown;
  readonly requestId: unknown;
}

/** What the server's log receives while an effect runs, at the level the application runs at (Info). */
const capturing = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const entries: Logged[] = [];
  const logger = Logger.make(({ cause, fiber, logLevel, message }) => {
    entries.push({
      cause,
      level: logLevel,
      message,
      requestId: fiber.getRef(References.CurrentLogAnnotations)['requestId'],
    });
  });
  return {
    entries,
    run: effect.pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
    ),
  };
};

const hasReason = Schema.is(Schema.Struct({ reason: Schema.String }));
const reasonsOf = (entries: readonly Logged[]) =>
  entries.flatMap(({ message }) =>
    (Array.isArray(message) ? message : [message]).filter(hasReason).map(({ reason }) => reason),
  );

// B3-F15, AC8 (review M3): every answer that is not a page reaches the server's log, each with its own reason
it.effect('records the reason of every answer that is not a page at the level the server runs at', () =>
  Effect.gen(function* recorded() {
    const cases = [
      { expected: 'NOT_DISCLOSED', owners: { gate: hidden }, rawPath: productPath },
      { expected: 'ADDRESS_UNKNOWN', owners: shown, rawPath: '/cs/produkt/nic' },
      { expected: 'MALFORMED_URL', owners: shown, rawPath: '/%FF' },
      { expected: 'LANGUAGE_UNSUPPORTED', owners: shown, rawPath: '/de/produkt/x' },
      {
        expected: 'OWNER_INDETERMINATE',
        owners: { gate: Effect.fail(new OwnerIndeterminateError({ reason: 'cannot verify' })) },
        rawPath: productPath,
      },
      { expected: 'ADDRESS_RETIRED', owners: shown, rawPath: '/cs/produkt/stazeno' },
    ] as const;
    for (const { expected, owners, rawPath } of cases) {
      const served = world({
        ...owners,
        addresses: [productRow],
        gone: '/cs/produkt/stazeno',
      });
      const { entries, run } = capturing(served.resolve({ rawPath, rawQuery: `variant=${uuid(20)}` }));
      yield* run;
      expect(reasonsOf(entries)).toContain(expected);
      expect(entries.every(({ level }) => LogLevel.isGreaterThanOrEqualTo(level, 'Info'))).toBe(true);
    }
  }),
);

// B3-F15 (review M3): an outage is a warning, absence is information, and nothing logs the request's own identifiers
it.effect('logs an outage as a warning and absence as information, and never a path, a host or an identifier', () =>
  Effect.gen(function* levels() {
    const outage = world({
      addresses: [productRow],
      gate: Effect.fail(new OwnerIndeterminateError({ reason: `cannot verify ${productPath}` })),
    });
    const warned = capturing(outage.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` }));
    yield* warned.run;
    expect(warned.entries.map(({ level }) => level)).toContain('Warn');
    const absent = capturing(world({ ...shown, addresses: [productRow] }).resolve({ rawPath: '/cs/produkt/nic' }));
    yield* absent.run;
    expect(absent.entries.map(({ level }) => level)).toEqual(['Info']);
    for (const { entries } of [warned, absent]) {
      expect(JSON.stringify(entries.map(({ message }) => message))).not.toContain('/cs/produkt');
    }
  }),
);

// review M3: the caller's request-scoped correlation id is carried to every record of that request, and none is shared
it.effect('carries the correlation id of the request to its record', () =>
  Effect.gen(function* correlated() {
    const served = world({ ...shown, addresses: [productRow] });
    const first = capturing(
      served.resolve({ rawPath: '/cs/produkt/nic' }).pipe(Effect.annotateLogs({ requestId: 'req-1' })),
    );
    yield* first.run;
    const second = capturing(
      served.resolve({ rawPath: '/cs/produkt/nic' }).pipe(Effect.annotateLogs({ requestId: 'req-2' })),
    );
    yield* second.run;
    expect(first.entries.map(({ requestId }) => requestId)).toEqual(['req-1']);
    expect(second.entries.map(({ requestId }) => requestId)).toEqual(['req-2']);
  }),
);

// B3-F07, B3-F15 (review M4): a defect is its own reason, not an owner that did not answer, and its cause is logged
it.effect('names a defect as its own reason and logs its cause at the error level', () =>
  Effect.gen(function* defect() {
    const served = world({ addresses: [productRow], gate: Effect.die('boom') });
    const { entries, run } = capturing(served.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` }));
    const answered = yield* run;
    expect(answered.publicOutcome).toMatchObject({ outcome: 'UNAVAILABLE' });
    expect(answered.diagnostic).toEqual({ reason: 'INTERNAL_DEFECT' });
    const error = entries.find(({ level }) => level === 'Error');
    expect(error).toBeDefined();
    expect(error === undefined ? 0 : Cause.pretty(error.cause).length).toBeGreaterThan(0);
    expect(JSON.stringify(error?.message)).not.toContain(productPath);
  }),
);

// B3-F15, review N7: a defect that quotes a credential or an identifier of a person reaches the log of the server redacted,
// through the logger the application runs with (a path or a host a defect quotes is public text and is not withheld)
it.effect('writes the cause of a defect through the redacting logger without a credential or a person identifier', () =>
  Effect.gen(function* redacted() {
    const secret = 'client-secret-value-0001';
    const person = 'customer-enrollments/0198c000-0000-7000-8000-00000000beef';
    const message = [
      `cannot read https://obchod.example.test${productPath}?token=hunter2-not-for-logs&variant=ok`,
      'Authorization: Bearer abcdefgh12345678abcdefgh',
      `the issuer refused ${secret}`,
      `/api/${person}`,
    ].join(' ');
    const served = world({ addresses: [productRow], gate: Effect.die(new Error(message)) });
    const lines: string[] = [];
    const base = yield* Console.Console;
    const lineConsole: Console.Console = Object.assign(Object.create(base), {
      log: (...args: readonly unknown[]) => {
        lines.push(args.map(String).join(' '));
      },
    });
    const answered = yield* served
      .resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` })
      .pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set([redactingLogger([Redacted.make(secret)])])),
        Effect.provideService(Console.Console, lineConsole),
        Effect.provideService(References.MinimumLogLevel, 'Info'),
      );
    expect(answered.diagnostic).toEqual({ reason: 'INTERNAL_DEFECT' });
    const written = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const leaked of [secret, 'hunter2-not-for-logs', 'abcdefgh12345678abcdefgh', '00000000beef']) {
      expect(written).not.toContain(leaked);
    }
  }),
);

// B3-F07 (review L5): a request that is not decided in time is an owner that did not answer, and it is not waited for
it.effect('answers a request that outlasts its deadline as an owner that did not answer', () =>
  Effect.gen(function* slow() {
    const served = world({ addresses: [productRow], gate: Effect.never });
    const fiber = yield* Effect.forkChild(served.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` }));
    yield* TestClock.adjust('11 seconds');
    const answered = yield* Fiber.join(fiber);
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE' });
    expect(answered.diagnostic).toEqual({ reason: 'OWNER_UNAVAILABLE' });
    expect(served.calls.gate).toHaveLength(1);
  }),
);
