import { DeliveryAttemptIdSchema } from '@app/communications-contracts/communication-intake';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { idempotencyKeyOf } from '../../src/idempotency-key.ts';

/**
 * [#1643 GOLD F2] The idempotency key is unique in the provider's scope: two deployments that share a Resend account and
 * derive the same attempt id (a staging copy of production, a re-seeded environment) must not collide within Resend's
 * 24 hours. The key names the attempt and the environment of the binding.
 */

const ATTEMPT = DeliveryAttemptIdSchema.make('3c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a13');
const OTHER_ATTEMPT = DeliveryAttemptIdSchema.make('4c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a14');
const isKey = Schema.is(ProviderBindingSchema.fields.idempotencyKey);

describe('the idempotency key of one attempt (#1643)', () => {
  it('differs between two environments for the same attempt', () => {
    expect(idempotencyKeyOf('production', ATTEMPT)).not.toBe(idempotencyKeyOf('staging', ATTEMPT));
  });

  it('is the same for the same attempt in the same environment, whenever it is made', () => {
    expect(idempotencyKeyOf('production', ATTEMPT)).toBe(idempotencyKeyOf('production', ATTEMPT));
    expect(idempotencyKeyOf('production', ATTEMPT)).toBe(`ontos-production-attempt-${ATTEMPT}`);
  });

  it('differs between two attempts in one environment', () => {
    expect(idempotencyKeyOf('production', ATTEMPT)).not.toBe(idempotencyKeyOf('production', OTHER_ATTEMPT));
  });

  it.each(['e', 'production', 'stage.eu_1-a', 'e'.repeat(64)])(
    'is a safe binding value within Resend’s 256 characters for the environment %s',
    (environment) => {
      const key = idempotencyKeyOf(environment, ATTEMPT);
      expect(isKey(key)).toBe(true);
      expect(key.length).toBeLessThanOrEqual(256);
    },
  );
});
