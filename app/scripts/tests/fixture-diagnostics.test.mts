import { expect, it } from 'effect-rstest';
import { Effect } from 'effect';
import { describeFixtureDiagnostics, fixtureDiagnosticTail } from '../integration/support/fixture-diagnostics.mts';

const privateValue = 'synthetic-private-marker';
const visible = 'synthetic-visible-marker';
const key = ['pass', 'word'].join('');
for (const [index, credential] of [
  `Bearer ${privateValue}`,
  `Authorization: Basic ${privateValue}`,
  `Cookie: session=${privateValue}; refresh=${privateValue}`,
  `Set-Cookie: session=${privateValue}; HttpOnly`,
  `${key}=${privateValue}`,
  `"${key}":\n"${privateValue}"`,
  String.raw`"${key}": "escaped\"${privateValue}"`,
  `DATABASE_ADMIN_URL=postgres://fixture:${privateValue}@localhost/fixture`,
  `connectionString: "postgresql://fixture@localhost/fixture?${key}=${privateValue}"`,
  `dsn: postgres://${privateValue}@localhost/fixture`,
  `access_token: ${privateValue}`,
  `SPICEDB_PRESHARED_KEY: ${privateValue}`,
  `eyJheader.${privateValue}.signature`,
  `${key}=${privateValue.repeat(500)}`,
].entries()) {
  it(`keeps surrounding diagnostics without leaking credential ${index + 1}`, () => {
    const tail = fixtureDiagnosticTail(`before-${visible}\n${credential}\nafter-${visible}`);
    expect(tail).not.toContain(privateValue);
    expect(tail).toContain(`before-${visible}`);
    expect(tail).toContain(`after-${visible}`);
  });
}

it.effect('keeps gateway failure data private while reporting successful diagnostics', () =>
  Effect.gen(function* gatewayDiagnostics() {
    const failed = yield* describeFixtureDiagnostics(Effect.fail(privateValue));
    expect(failed).not.toContain(privateValue);
    expect(failed.trim().length).toBeGreaterThan(0);
    const success = yield* describeFixtureDiagnostics(Effect.succeed({ owner: visible }));
    expect(success).toContain(visible);
  }),
);
