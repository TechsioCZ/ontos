import { Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { packagedStartupFailureReason } from '../support/server-owner-relay-native-fixture.ts';

it('reports the native exit and known startup failure without exposing child output', () => {
  const reason = packagedStartupFailureReason(1, [
    Redacted.make('Error [ERR_UNKNOWN_FILE_EXTENSION]: private/path/component.tsx'),
    Redacted.make('Bearer test-private-credential'),
  ]);
  expect(reason).toContain('exit=1');
  expect(reason.split('ERR_UNKNOWN_FILE_EXTENSION')).toHaveLength(2);
  expect(reason).not.toMatch(/private|Bearer|postgresql|example\.test|credential-url/u);
});

it('deduplicates fixed error categories while withholding configuration values', () => {
  const reason = packagedStartupFailureReason(2, [
    Redacted.make('ConfigError: postgresql://private-user:private-password@private-host/database'),
    Redacted.make('ConfigError: private-signing-key'),
    Redacted.make('SchemaError: private-account@example.test'),
  ]);
  expect(reason).toContain('exit=2');
  expect(reason.split('ConfigError')).toHaveLength(2);
  expect(reason.split('SchemaError')).toHaveLength(2);
  expect(reason).not.toMatch(/private|Bearer|postgresql|example\.test|credential-url/u);
});

it('still refuses a clean exit before readiness when no known error is present', () => {
  const reason = packagedStartupFailureReason(0, [Redacted.make('private-child-output')]);
  expect(reason).toContain('exit=0');
  expect(reason).not.toContain('private-child-output');
});

it('names a packaged workspace package Node refuses to load from its traced node_modules copy', () => {
  const reason = packagedStartupFailureReason(1, [
    Redacted.make(
      'Error [ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING]: Stripping types is currently unsupported for files under node_modules, for "private/path/node_modules/@app/shared-contracts/src/credential-url.ts"',
    ),
  ]);
  expect(reason).toContain('exit=1');
  expect(reason.split('ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING')).toHaveLength(2);
  expect(reason).not.toMatch(/private|Bearer|postgresql|example\.test|credential-url/u);
});
