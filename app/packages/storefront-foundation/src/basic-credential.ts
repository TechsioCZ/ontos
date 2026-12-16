import { Redacted } from 'effect';

const formEncoded = (value: Redacted.Redacted): string =>
  new URLSearchParams({ v: Redacted.value(value) }).toString().slice(2);

/** RFC 6749 section 2.3.1: the id and the secret are form-encoded before they are joined. */
export const basicCredential = (clientId: Redacted.Redacted, clientSecret: Redacted.Redacted): Redacted.Redacted => {
  const pair = btoa([formEncoded(clientId), formEncoded(clientSecret)].join(':'));
  return Redacted.make(`Basic ${pair}`);
};
