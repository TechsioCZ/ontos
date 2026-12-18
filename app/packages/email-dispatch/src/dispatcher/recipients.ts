import { Config, ConfigProvider, Effect, Option, Schema } from 'effect';

// Which recipients are test addresses is decided by the DOMAIN alone, never by words in the local part: a real customer
// such as martin.testa@firma.cz or contest@firma.cz is a real customer.

/**
 * Reserved test domains, each including its subdomains: the RFC 2606 / RFC 6761 names and the domains the seed data
 * uses (`*.demo`, `demo.ontos`, `example.cz` in the e-shop seed, `demo@test.com` as the local owner).
 */
const RESERVED_TEST_DOMAINS = [
  'example',
  'example.com',
  'example.net',
  'example.org',
  'invalid',
  'local',
  'localhost',
  'test',
  'demo',
  'demo.ontos',
  'example.cz',
  'test.com',
] as const;

const ADDRESS = /^[^\s<>@]+@[^\s<>@][^\s<>@.]*\.[^\s<>@]+$/u;

/**
 * Where one recipient may receive e-mail:
 * - `real`: the deployment's provider;
 * - `test`: a reserved test domain, only ever the environment's test sink, never the provider;
 * - `invalid`: not a deliverable address at all.
 */
export const RecipientKindSchema = Schema.Literals(['invalid', 'real', 'test']);
export type RecipientKind = typeof RecipientKindSchema.Type;

export const recipientKind = (address: string): RecipientKind => {
  const value = address.trim().toLowerCase();
  if (!ADDRESS.test(value)) {
    return 'invalid';
  }
  const domain = value.slice(value.lastIndexOf('@') + 1).replace(/(?<!\.)\.+$/u, '');
  return RESERVED_TEST_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))
    ? 'test'
    : 'real';
};

export const isTestRecipient = (address: string): boolean => recipientKind(address) === 'test';

export interface TestCaptureRoute {
  readonly host: string;
  readonly port: number;
}

/**
 * The environment's test sink, configured only explicitly: `EMAIL_TEST_SMTP_HOST` and `EMAIL_TEST_SMTP_PORT` (the local
 * demo sets the second Mailpit, 127.0.0.1:1026). Without a host there is no sink and test recipients are skipped.
 */
export const TestCaptureEnvironmentSchema = Schema.Struct({
  EMAIL_TEST_SMTP_HOST: Schema.optionalKey(Schema.String),
  EMAIL_TEST_SMTP_PORT: Schema.optionalKey(Schema.String),
});
export type TestCaptureEnvironment = typeof TestCaptureEnvironmentSchema.Encoded;

const readTestCaptureConfiguration = Effect.fn('EmailRecipients.testCaptureConfiguration')(function* captureSettings(
  provider: ConfigProvider.ConfigProvider,
) {
  const host = yield* Config.schema(Schema.Trim, 'EMAIL_TEST_SMTP_HOST').pipe(Config.withDefault('')).parse(provider);
  if (host === '') {
    return Option.none<TestCaptureRoute>();
  }
  const port = yield* Config.schema(
    Schema.Trim.pipe(
      Schema.decodeTo(Schema.FiniteFromString),
      Schema.decodeTo(Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 }))),
    ),
    'EMAIL_TEST_SMTP_PORT',
  ).parse(provider);
  return Option.some({ host, port });
});

export const testCaptureConfiguration = ConfigProvider.ConfigProvider.pipe(
  Effect.flatMap(readTestCaptureConfiguration),
);

export const testCaptureFromEnvironment = (environment: TestCaptureEnvironment) =>
  readTestCaptureConfiguration(ConfigProvider.fromUnknown(environment, { preserveEmptyStrings: true }));
