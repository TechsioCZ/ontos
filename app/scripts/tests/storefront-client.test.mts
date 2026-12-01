import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { StorefrontClientCommandError, decodeStorefrontClientArguments } from '../storefront-client.mts';
import type { StorefrontClientFlags } from '../storefront-client.mts';

const valid: StorefrontClientFlags = {
  operator: 'ops@example.test',
  principalId: '6f1c2a40-0d4b-4c6e-9a51-3b2f0e7d8c91',
  reason: 'A new shop of the Tenant goes live.',
  tenantId: '0b8e7f52-41f6-4f1d-8c2e-6a5d9b3c7e10',
};

describe('storefront client operator arguments', () => {
  it.effect('accepts one exact Principal with a recorded operator and reason, trimming both', () =>
    Effect.gen(function* acceptsExactClient() {
      const decoded = yield* decodeStorefrontClientArguments({
        ...valid,
        operator: `  ${valid.operator} `,
        reason: ` ${valid.reason}  `,
      });
      expect(decoded).toEqual(valid);
    }),
  );

  it.effect('rejects identifiers and evidence that do not name one recorded decision', () =>
    Effect.gen(function* rejectsArguments() {
      for (const invalid of [
        { ...valid, tenantId: 'tenant-1' },
        { ...valid, principalId: valid.principalId.toUpperCase() },
        { ...valid, principalId: `${valid.principalId} ` },
        { ...valid, operator: '   ' },
        { ...valid, reason: 'line one\nline two' },
        { ...valid, operator: 'o'.repeat(201) },
        { ...valid, reason: 'r'.repeat(2001) },
      ]) {
        const error = yield* Effect.flip(decodeStorefrontClientArguments(invalid));
        expect(Schema.is(StorefrontClientCommandError)(error)).toBe(true);
      }
    }),
  );
});
