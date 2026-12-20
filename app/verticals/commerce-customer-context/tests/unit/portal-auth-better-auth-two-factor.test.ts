import { expect, it } from 'effect-rstest';

import {
  OTP_CODE_PATTERN,
  otpStorageIdentifierOf,
  storedOneTimeCodeOf,
} from '../../api/portal-auth/provider/better-auth-two-factor.ts';

it('the adapter reads exactly the shapes it names', () => {
  expect(otpStorageIdentifierOf('user-1!session-1')).toBe('2fa-otp-user-1!session-1');
  expect(storedOneTimeCodeOf('482913:2')).toStrictEqual({ code: '482913', failedAttempts: 2 });
  expect(storedOneTimeCodeOf('482913')).toStrictEqual({ code: '482913', failedAttempts: 0 });
  expect(OTP_CODE_PATTERN.test('482913')).toBe(true);
  expect(OTP_CODE_PATTERN.test('48291a')).toBe(false);
  expect(OTP_CODE_PATTERN.test('1234567890123')).toBe(false);
});
