import { Option, Redacted, Result } from 'effect';
import { Base64 } from 'effect/encoding';

/*
 * HTTP Basic client authentication as RFC 6749 2.3.1 defines it: the identifier and the secret are each
 * form-encoded before they are joined and Base64-encoded.
 */

const MAXIMUM_HEADER_LENGTH = 2048;
const MAXIMUM_CLIENT_ID_LENGTH = 200;
const MAXIMUM_SECRET_LENGTH = 512;
const BASIC_PATTERN = /^basic +(?<credentials>[A-Za-z0-9+/]+={0,2}) *$/iu;

export interface BasicClientCredentials {
  readonly clientId: string;
  readonly secret: Redacted.Redacted;
}

const formDecode = (value: string): Option.Option<string> =>
  Result.getSuccess(Result.try(() => decodeURIComponent(value.replaceAll('+', ' '))));

const bounded = (maximum: number) => (value: string) => value.length > 0 && value.length <= maximum;

/** None for anything that is not one well-formed `Basic` credential pair. */
export const parseBasicClientCredentials = (
  authorization: Redacted.Redacted | undefined,
): Option.Option<BasicClientCredentials> => {
  const header = authorization === undefined ? undefined : Redacted.value(authorization);
  if (header === undefined || header.length > MAXIMUM_HEADER_LENGTH) {
    return Option.none();
  }
  const encoded = BASIC_PATTERN.exec(header)?.groups?.['credentials'];
  if (encoded === undefined) {
    return Option.none();
  }
  const decoded = Base64.decodeString(encoded);
  if (Result.isFailure(decoded)) {
    return Option.none();
  }
  const separator = decoded.success.indexOf(':');
  if (separator === -1) {
    return Option.none();
  }
  return Option.all({
    clientId: Option.filter(formDecode(decoded.success.slice(0, separator)), bounded(MAXIMUM_CLIENT_ID_LENGTH)),
    secret: Option.filter(formDecode(decoded.success.slice(separator + 1)), bounded(MAXIMUM_SECRET_LENGTH)),
  }).pipe(Option.map(({ clientId, secret }) => ({ clientId, secret: Redacted.make(secret) })));
};
