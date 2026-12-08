import { Result, Schema, flow } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  MessageHandoffOutcomeSchema,
  MessageHandoffResultSchema,
  ProviderObservationInputSchema,
} from '../../src/message-handoff.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const intentId = '22222222-2222-4222-8222-222222222222';
const attemptId = '33333333-3333-4333-8333-333333333333';
const identity = { attemptId, intentId, tenantId };

const accepts = (schema: Schema.Decoder<unknown>) => flow(Schema.decodeUnknownResult(schema), Result.isSuccess);

describe('the handoff result the Messaging Adapter returns (step 21 contract, #1402 #1403 #1411)', () => {
  it('names every answer the adapter can give, each bound to its own tenant, intent and attempt', () => {
    const outcomes = [
      { kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'ref-1' },
      { kind: 'INDETERMINATE', reason: 'timeout' },
      { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' },
      { kind: 'REJECTED', reason: 'rate_limited' },
      { kind: 'UNAVAILABLE', reason: 'configuration' },
      { field: 'to', kind: 'MESSAGE_INVALID', proof: 'PROVIDER_NOT_ASKED', reason: 'invalid_format' },
    ];
    for (const outcome of outcomes) {
      expect(accepts(MessageHandoffOutcomeSchema)(outcome)).toBe(true);
      expect(accepts(MessageHandoffResultSchema)({ ...identity, outcome })).toBe(true);
    }
    expect(accepts(MessageHandoffResultSchema)({ attemptId, outcome: outcomes[0] })).toBe(false);
  });

  it('keeps why the call boundary refused a call, from a closed list, and only for a refused call (T3-8)', () => {
    const refused = { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' } as const;
    for (const refusal of [
      'BLOCKED',
      'CURRENT_GATE',
      'NO_TIME_LEFT',
      'PERMIT_NOT_CONFIRMED',
      'TEMPLATE_GATE',
      'WINDOW_CLOSED',
    ]) {
      expect(Schema.decodeUnknownSync(MessageHandoffOutcomeSchema)({ ...refused, refusal })).toEqual({
        ...refused,
        refusal,
      });
    }
    expect(accepts(MessageHandoffOutcomeSchema)({ ...refused, refusal: 'SOMETHING_ELSE' })).toBe(false);
    // no adapter is not a refusal of the call boundary: a refusal given with it is never kept
    const noAdapter = { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' } as const;
    expect(Schema.decodeUnknownSync(MessageHandoffOutcomeSchema)({ ...noAdapter, refusal: 'BLOCKED' })).toEqual(
      noAdapter,
    );
  });

  it('says CALL_NOT_AUTHORIZED when the call boundary refused, and may carry the HTTP status of an unusable provider (#1617)', () => {
    expect(accepts(MessageHandoffOutcomeSchema)({ kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' })).toBe(true);
    expect(accepts(MessageHandoffOutcomeSchema)({ kind: 'NOT_ATTEMPTED', reason: 'PREPARATION_STOPPED' })).toBe(false);
    const unavailable = { kind: 'UNAVAILABLE', reason: 'provider_unavailable' };
    expect(Schema.decodeUnknownSync(MessageHandoffOutcomeSchema)({ ...unavailable, providerStatus: 409 })).toEqual({
      ...unavailable,
      providerStatus: 409,
    });
    for (const providerStatus of ['409', 409.5, 42, 600]) {
      expect(accepts(MessageHandoffOutcomeSchema)({ ...unavailable, providerStatus })).toBe(false);
    }
  });

  it('refuses a message-invalid answer without the proof that the provider was never asked', () => {
    const guess = { field: 'to', kind: 'MESSAGE_INVALID', reason: 'invalid_format' };
    expect(accepts(MessageHandoffOutcomeSchema)(guess)).toBe(false);
    expect(accepts(MessageHandoffOutcomeSchema)({ ...guess, proof: 'PROVIDER_ASKED' })).toBe(false);
    expect(accepts(MessageHandoffOutcomeSchema)({ ...guess, proof: 'PROVIDER_NOT_ASKED' })).toBe(true);
  });

  it('has no field for a provider payload, an address, markup or a secret', () => {
    const outcome = { kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'ref-1' };
    expect(accepts(MessageHandoffOutcomeSchema)({ ...outcome, providerRef: 'person@example.test' })).toBe(false);
    expect(accepts(MessageHandoffOutcomeSchema)({ ...outcome, providerRef: '<b>x</b>' })).toBe(false);
    const decoded = Schema.decodeUnknownSync(MessageHandoffOutcomeSchema)({ ...outcome, payload: 'secret' });
    expect(Object.keys(decoded)).not.toContain('payload');
  });
});

describe('the provider observation input (step 22 hands evidence to Communications)', () => {
  const base = {
    ...identity,
    observationKey: 'event-1',
    observedAt: '2026-11-25T10:00:00.000Z',
    providerKey: 'fixture-provider',
  };

  it('accepts exactly the four proofs, each with the basis that can prove it', () => {
    const valid = [
      { basis: 'PROVIDER_EVENT', kind: 'ACCEPTANCE_PROVEN' },
      { basis: 'RECONCILIATION', kind: 'ACCEPTANCE_PROVEN' },
      { basis: 'RECONCILIATION', kind: 'NON_ACCEPTANCE_PROVEN' },
      { basis: 'PROVIDER_EVENT', kind: 'DELIVERY_PROVEN' },
      { basis: 'PROVIDER_EVENT', failureClass: 'BOUNCED_PERMANENT', kind: 'DELIVERY_FAILED' },
    ];
    for (const evidence of valid) {
      expect(accepts(ProviderObservationInputSchema)({ ...base, evidence })).toBe(true);
    }
    const invalid = [
      { basis: 'PROVIDER_EVENT', kind: 'NON_ACCEPTANCE_PROVEN' },
      { basis: 'RECONCILIATION', kind: 'DELIVERY_PROVEN' },
      { basis: 'PROVIDER_EVENT', kind: 'DELIVERY_FAILED' },
    ];
    for (const evidence of invalid) {
      expect(accepts(ProviderObservationInputSchema)({ ...base, evidence })).toBe(false);
    }
  });

  it("says when a drop after the send was the provider's own suppression list (HR-35, #1672), and only for a drop", () => {
    const suppressed = {
      basis: 'PROVIDER_EVENT',
      dropCause: 'PROVIDER_SUPPRESSION_LIST',
      failureClass: 'DROPPED_BY_PROVIDER',
      kind: 'DELIVERY_FAILED',
    };
    const strict = Schema.decodeUnknownSync(ProviderObservationInputSchema, { onExcessProperty: 'error' });
    expect(strict({ ...base, evidence: suppressed }).evidence).toEqual(suppressed);
    // a drop of another kind keeps saying only that it is a drop
    expect(
      strict({
        ...base,
        evidence: { basis: 'PROVIDER_EVENT', failureClass: 'DROPPED_BY_PROVIDER', kind: 'DELIVERY_FAILED' },
      }).evidence,
    ).not.toHaveProperty('dropCause');
    for (const evidence of [
      { ...suppressed, failureClass: 'BOUNCED_PERMANENT' },
      { ...suppressed, failureClass: 'BOUNCED_TRANSIENT' },
      { ...suppressed, dropCause: 'RECIPIENT_UNSUBSCRIBED' },
      { basis: 'PROVIDER_EVENT', dropCause: 'PROVIDER_SUPPRESSION_LIST', kind: 'DELIVERY_PROVEN' },
    ]) {
      expect(() => strict({ ...base, evidence })).toThrow();
    }
  });

  it('keeps a Tenant claim a claim and carries no provider payload', () => {
    const decoded = Schema.decodeUnknownSync(ProviderObservationInputSchema)({
      ...base,
      evidence: { basis: 'PROVIDER_EVENT', kind: 'DELIVERY_PROVEN' },
      payload: { to: 'person@example.test' },
    });
    expect(Object.keys(decoded).toSorted()).toEqual([
      'attemptId',
      'evidence',
      'intentId',
      'observationKey',
      'observedAt',
      'providerKey',
      'tenantId',
    ]);
  });
});
