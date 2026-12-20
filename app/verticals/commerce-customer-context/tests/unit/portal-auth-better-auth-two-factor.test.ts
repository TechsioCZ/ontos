import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  OTP_CODE_PATTERN,
  VERIFIED_BETTER_AUTH_VERSION,
  otpStorageIdentifierOf,
  storedOneTimeCodeOf,
} from '../../api/portal-auth/provider/better-auth-two-factor.ts';

/** This vertical's own dependency, as pnpm links it: the package the deployment actually runs. */
const betterAuthRoot = path.join(import.meta.dirname, '..', '..', 'node_modules', 'better-auth');
const PackageManifestSchema = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const installedVersion = (): string =>
  Schema.decodeUnknownSync(PackageManifestSchema)(readFileSync(path.join(betterAuthRoot, 'package.json'), 'utf-8'))
    .version;

describe('The Better Auth two-factor coupling (E-08 canary)', () => {
  it('the installed Better Auth is the release the adapter was verified against', () => {
    expect(installedVersion()).toBe(VERIFIED_BETTER_AUTH_VERSION);
  });

  it('the adapter reads exactly the shapes it names', () => {
    expect(otpStorageIdentifierOf('user-1!session-1')).toBe('2fa-otp-user-1!session-1');
    expect(storedOneTimeCodeOf('482913:2')).toStrictEqual({ code: '482913', failedAttempts: 2 });
    expect(storedOneTimeCodeOf('482913')).toStrictEqual({ code: '482913', failedAttempts: 0 });
    expect(OTP_CODE_PATTERN.test('482913')).toBe(true);
    expect(OTP_CODE_PATTERN.test('48291a')).toBe(false);
    expect(OTP_CODE_PATTERN.test('1234567890123')).toBe(false);
  });
});
