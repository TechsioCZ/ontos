import { expect, it } from 'effect-rstest';

import { AddressStoreUnavailableError } from '@app/storefront-foundation/address';
import { HostAdmissionUnavailableError, StorefrontProfileInvalidError } from '@app/storefront-foundation/host';
import {
  OwnerCapabilityMissingError,
  OwnerConfigurationError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import { Redacted, Schema } from 'effect';

const secret = 'Bearer must-never-be-encoded';
const cause = Redacted.make({ headers: { authorization: secret } });
const stated = { cause, reason: 'Test failure' };

const failures = [
  [AddressStoreUnavailableError, new AddressStoreUnavailableError(stated)],
  [HostAdmissionUnavailableError, new HostAdmissionUnavailableError(stated)],
  [StorefrontProfileInvalidError, new StorefrontProfileInvalidError(stated)],
  [OwnerCapabilityMissingError, new OwnerCapabilityMissingError({ ...stated, capability: 'SCOPED_CONTENT' })],
  [OwnerConfigurationError, new OwnerConfigurationError(stated)],
  [OwnerIndeterminateError, new OwnerIndeterminateError(stated)],
  [OwnerRateLimitedError, new OwnerRateLimitedError(stated)],
  [OwnerResponseMismatchError, new OwnerResponseMismatchError(stated)],
  [OwnerUnavailableError, new OwnerUnavailableError(stated)],
] as const;

it('never encodes or prints the cause of a failure', () => {
  for (const [schema, failure] of failures) {
    const encoded = Schema.encodeUnknownSync(Schema.toCodecJson(schema))(failure);
    expect(JSON.stringify(encoded), failure._tag).not.toContain(secret);
    expect(JSON.stringify(failure), failure._tag).not.toContain(secret);
  }
});

it('keeps the owner code and correlation id of a failure', () => {
  const failure = new OwnerUnavailableError({
    correlationId: 'correlation-1',
    ownerCode: 'CONTENT_UNAVAILABLE',
    reason: 'Test outage',
  });
  expect(Schema.encodeUnknownSync(OwnerUnavailableError)(failure)).toMatchObject({
    correlationId: 'correlation-1',
    ownerCode: 'CONTENT_UNAVAILABLE',
  });
});
