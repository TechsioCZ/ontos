import { describe, expect, it } from 'effect-rstest';
import { Effect, Exit, Schema } from 'effect';

import {
  CurrentStorefrontApplicationRequestSchema,
  CurrentStorefrontApplicationResponseSchema,
  StorefrontAllowedOriginsSchema,
  executeCurrentStorefrontApplicationWithAuthorization,
} from '../../src/index.ts';

const request = Schema.decodeSync(CurrentStorefrontApplicationRequestSchema)({
  effectiveAt: '2026-09-22T10:00:00.000Z',
  requestedChannel: 'B2C',
  storefrontAppId: 'shop-cz',
  tenantId: '22222222-2222-4222-8222-222222222222',
});

describe('Storefront Registry Current Storefront Application public contract', () => {
  it('strictly binds Tenant, Storefront Application, requested channel, and effective instant', () => {
    expect(Schema.decodeSync(CurrentStorefrontApplicationRequestSchema)(request)).toEqual(request);
    expect(() =>
      Schema.decodeSync(CurrentStorefrontApplicationRequestSchema)({ ...request, effectiveAt: '2026-09-22T10:00:00Z' }),
    ).toThrow();
    expect(() =>
      Schema.decodeSync(CurrentStorefrontApplicationRequestSchema)({ ...request, storefrontAppId: 'Shop CZ' }),
    ).toThrow();
    const requestWithExtraField = { ...request, extra: true };
    // The governed read runtime decodes read input closed (core-runtime `reads/runtime.ts`).
    const decodeReadInput = Schema.decodeUnknownSync(CurrentStorefrontApplicationRequestSchema, {
      onExcessProperty: 'error',
    });
    expect(() => decodeReadInput(requestWithExtraField)).toThrow();
  });

  it('accepts Current evidence only when it proves channel, lifecycle, and interval applicability', () => {
    const current = {
      ...request,
      allowedChannels: ['B2C', 'B2B'] as const,
      allowedOrigins: ['https://shop.example.cz'],
      effectiveInterval: {
        effectiveFrom: '2026-09-01T00:00:00.000Z',
        effectiveTo: '2026-10-01T00:00:00.000Z',
      },
      lifecycle: 'ACTIVE' as const,
      nextApplicabilityBoundary: '2026-10-01T00:00:00.000Z',
      observedAt: '2026-09-22T09:59:59.000Z',
      outcome: 'CURRENT' as const,
      ownerRevision: 'storefront-application:41',
    };
    expect(Schema.decodeSync(CurrentStorefrontApplicationResponseSchema)(current)).toEqual(current);
    expect(() =>
      Schema.decodeSync(CurrentStorefrontApplicationResponseSchema)({
        ...current,
        allowedChannels: ['B2B'],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeSync(CurrentStorefrontApplicationResponseSchema)({
        ...current,
        observedAt: '2026-09-22T10:00:00.001Z',
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeSync(CurrentStorefrontApplicationResponseSchema)({
        ...current,
        effectiveInterval: { ...current.effectiveInterval, effectiveTo: request.effectiveAt },
      }),
    ).toThrow();
  });

  it('admits only origins exactly as a browser sends them, unique and at most twenty', () => {
    const admits = Schema.is(StorefrontAllowedOriginsSchema);
    expect(admits(['https://shop.example.cz', 'https://shop.example.cz:8443', 'http://localhost:3000'])).toBe(true);
    expect(admits([])).toBe(true);
    for (const origin of [
      'https://Shop.example.cz',
      'https://shop.example.cz/',
      'https://shop.example.cz:443',
      'https://shop.example.cz/path',
      'https://user@shop.example.cz',
      'https://*.example.cz',
      'wss://shop.example.cz',
      'shop.example.cz',
    ]) {
      expect(admits([origin]), origin).toBe(false);
    }
    expect(admits(['https://shop.example.cz', 'https://shop.example.cz'])).toBe(false);
    expect(admits(Array.from({ length: 21 }, (_, index) => `https://shop-${index}.example.cz`))).toBe(false);
  });

  it('publishes every typed non-Current outcome and rejects contradictory channel evidence', () => {
    const outcomes = [
      { ...request, outcome: 'NOT_FOUND', reason: 'Application does not exist' },
      {
        ...request,
        lifecycle: 'SUSPENDED',
        outcome: 'NOT_CURRENT',
        ownerRevision: 'storefront-application:39',
        reason: 'Application is suspended',
      },
      {
        ...request,
        allowedChannels: ['B2B'],
        outcome: 'CHANNEL_NOT_ALLOWED',
        ownerRevision: 'storefront-application:41',
        reason: 'Application does not serve B2C',
      },
      { ...request, outcome: 'UNAVAILABLE', reason: 'Owner unavailable', retryable: true },
      { ...request, outcome: 'UNVERIFIABLE', reason: 'Owner evidence is incomplete' },
      {
        ...request,
        observedAt: '2026-09-22T09:00:00.000Z',
        outcome: 'STALE',
        ownerRevision: 'storefront-application:40',
        reason: 'Owner evidence is stale',
      },
    ] as const;

    for (const outcome of outcomes) {
      expect(Schema.decodeSync(CurrentStorefrontApplicationResponseSchema)(outcome).outcome).toBe(outcome.outcome);
    }

    expect(() =>
      Schema.decodeSync(CurrentStorefrontApplicationResponseSchema)({
        ...outcomes[2],
        allowedChannels: ['B2C'],
      }),
    ).toThrow();
  });

  it.effect('strictly encodes the request before either governed client executor can invoke HTTP', () =>
    Effect.gen(function* verifyStrictClientEncoding() {
      const invalid = { ...request, effectiveAt: 'not-an-instant' };
      const exit = yield* Effect.exit(
        executeCurrentStorefrontApplicationWithAuthorization(invalid, 'credential', 'correlation'),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});
