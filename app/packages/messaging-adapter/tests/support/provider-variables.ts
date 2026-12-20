import { Effect, Logger, Redacted, References, Schema } from 'effect';

import { resolveProviderConfiguration } from '../../src/configuration.ts';

/**
 * FICTIONAL deployment variables of the adapter, built in memory. No value belongs to a real account, key or sender, and
 * none is read from an environment or a file.
 */

export const TENANT_A = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01';
export const TENANT_B = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a02';

export const DIGEST_KEY = 'fictional-digest-key-of-at-least-32-bytes';
export const digestKeyEntry = { key: DIGEST_KEY, ref: 'digest-key-1' };

export const senderA = {
  accountRef: 'account-a',
  apiKey: 're_fictional_secret_a',
  apiKeyAccountRef: 'account-a',
  configurationRef: 'sender-a-1',
  environment: 'production',
  from: 'Company A <no-reply@a.example.test>',
  tenantId: TENANT_A,
} as const;
export const senderB = {
  accountRef: 'account-b',
  apiKey: 're_fictional_secret_b',
  apiKeyAccountRef: 'account-b',
  configurationRef: 'sender-b-1',
  environment: 'production',
  from: 'Company B <no-reply@b.example.test>',
  tenantId: TENANT_B,
} as const;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const json = <Value>(value: Value) => Redacted.make(encodeJson(value));

/** Everything a run logged, as one text, so that a test can show what is NOT in it. */
export const capturedLogs = () => {
  const lines: string[] = [];
  const errors: unknown[] = [];
  const warnings: unknown[] = [];
  const logger = Logger.make(({ fiber, logLevel, message }) => {
    if (logLevel === 'Warn') {
      warnings.push(...(Array.isArray(message) ? message : [message]));
    }
    if (logLevel === 'Error') {
      errors.push(...(Array.isArray(message) ? message : [message]));
    }
    lines.push(encodeJson([logLevel, message, fiber.getRef(References.CurrentLogAnnotations)]));
  });
  /** Runs a program with this logger as its only one. */
  const capture = <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.provideService(program, Logger.CurrentLoggers, new Set([logger]));
  return { capture, errors, text: () => lines.join('\n'), warnings };
};

/** The configuration the three variables resolve to, with what was logged while resolving them. */
export const resolved = (variables: Parameters<typeof resolveProviderConfiguration>[0]) => {
  const logs = capturedLogs();
  return logs.capture(resolveProviderConfiguration(variables)).pipe(
    Effect.map((configuration) => ({
      configuration,
      errors: logs.errors,
      logged: logs.text(),
      warnings: logs.warnings,
    })),
  );
};

/** A fictional sender entry as a case writes it, wrong or not. */
export type SenderCase = Readonly<Record<string, boolean | string | undefined>>;

/** The two fictional senders of two Tenants with the digest key, and whatever a case overrides. */
export const twoSenders = (
  senders: readonly SenderCase[] = [senderA, senderB],
  overrides: Partial<Parameters<typeof resolveProviderConfiguration>[0]> = {},
) => ({ digestKey: json(digestKeyEntry), senders: json(senders), ...overrides });
