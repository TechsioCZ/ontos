import { Redacted, Result } from 'effect';
import { Base64 } from 'effect/encoding';

const SECRET_PREFIX = 'whsec_';

/** The HMAC key of a signing secret (`whsec_<base64>`), or none for a value that is no such secret. */
export const signingKeyOf = (secret: Redacted.Redacted): readonly Uint8Array[] => {
  const value = Redacted.value(secret);
  if (!value.startsWith(SECRET_PREFIX)) {
    return [];
  }
  const decoded = Base64.decode(value.slice(SECRET_PREFIX.length));
  return Result.isSuccess(decoded) && decoded.success.length > 0 ? [decoded.success] : [];
};
