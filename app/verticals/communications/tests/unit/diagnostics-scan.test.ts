import { Cause, Console, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { diagnostics, leaksIn, rendered } from '../support/diagnostics.ts';

/**
 * [#1636] The canary suite is only worth what its search finds: every way a protected text could ride into a log, a span, a
 * row or the process output is shown to be found here, so a clean canary run is a real "nothing there".
 */

const SECRET = 'LEAK-ONE-TIME-CODE';
const PROTECTED = ['LEAK-', 'puvodni@'];
const bytes = Buffer.from(`code ${SECRET}`, 'utf-8');

describe('the protected-text search finds a leak in every form (#1636)', () => {
  it('another letter case, an encoding, or the bytes of the text', () => {
    const forms = {
      base64: Buffer.from(`x${SECRET}`, 'utf-8').toString('base64'),
      base64Shifted: Buffer.from(`xx${SECRET}`, 'utf-8').toString('base64'),
      base64url: Buffer.from(SECRET, 'utf-8').toString('base64url'),
      byteArray: rendered(new Uint8Array(bytes)),
      bytesInJson: JSON.stringify(bytes),
      hex: `\\x${bytes.toString('hex')}`,
      hexBuffer: rendered(bytes),
      lower: 'sent to puvodni@example.test'.toUpperCase(),
      percent: encodeURIComponent('to=puvodni@example.test'),
    };
    for (const [name, text] of Object.entries(forms)) {
      expect([name, leaksIn(PROTECTED, [text]).length]).toEqual([name, 1]);
    }
    expect(leaksIn(PROTECTED, ['a closed code PROTECTED_RELEASE_DEFECT and p***@example.test'])).toEqual([]);
  });

  it('past the default depth, array length and string length of a rendering', () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: SECRET } } } } } } } } } };
    const long = [...Array.from({ length: 200 }, () => 'x'), SECRET];
    expect(leaksIn(PROTECTED, [rendered(deep), rendered(long), rendered('y'.repeat(20_000) + SECRET)])).toHaveLength(3);
  });

  it.live('an own property of a logged error, a span failure, and the console and process streams', () =>
    Effect.gen(function* captured() {
      const seen = diagnostics();
      const failure = Object.assign(new Error('closed'), { request: SECRET });
      yield* seen.capture(
        Effect.logError('closed code', Cause.die(failure)).pipe(
          Effect.andThen(Effect.logError(Cause.die(failure))),
          Effect.andThen(Effect.ignore(Effect.fail(failure).pipe(Effect.withSpan('failing')))),
          // the very sinks an adapter must never write to
          Effect.andThen(Console.log(SECRET)),
          Effect.andThen(
            Effect.sync(() => {
              process.stdout.write(`${SECRET}\n`);
              process.stderr.write(`${SECRET}\n`);
            }),
          ),
        ),
      );
      expect(leaksIn(PROTECTED, seen.logs)).toHaveLength(2);
      expect(leaksIn(PROTECTED, seen.spans)).toHaveLength(1);
      expect(leaksIn(PROTECTED, seen.output).length).toBeGreaterThanOrEqual(3);
    }),
  );
});
