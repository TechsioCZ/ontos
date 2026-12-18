import { StorefrontPublicOutcomeSchema } from '@app/storefront-url-contracts';
import type { StorefrontApplicationIdentity, StorefrontPublicOutcome } from '@app/storefront-url-contracts';
import { StorefrontUrlResolution } from '@app/storefront-foundation/resolution';
import type { PublicUrlRequest } from '@app/storefront-foundation/resolution';
import { Effect, Layer, Schema } from 'effect';

import { application } from './page.ts';

export const okOutcome = (stated: StorefrontApplicationIdentity = application): StorefrontPublicOutcome =>
  Schema.decodeUnknownSync(StorefrontPublicOutcomeSchema)({
    application: stated,
    canonical: 'https://shop.example.test/cs',
    language: 'cs-CZ',
    outcome: 'OK',
    revision: 1,
    target: { kind: 'HOMEPAGE' },
  });

export const outcomeOf = (outcome: typeof StorefrontPublicOutcomeSchema.Encoded): StorefrontPublicOutcome =>
  Schema.decodeUnknownSync(StorefrontPublicOutcomeSchema)(outcome);

/** A resolution that answers one outcome and records what it was asked. */
export const recordingResolution = (outcome: StorefrontPublicOutcome) => {
  const asked: PublicUrlRequest[] = [];
  return {
    asked,
    layer: Layer.succeed(StorefrontUrlResolution, {
      resolve: (request) => {
        asked.push(request);
        return Effect.succeed({ publicOutcome: outcome });
      },
    }),
  };
};

export const getRequest = (
  overrides: { headers?: Record<string, string>; method?: string; rawPath?: string; rawQuery?: string } = {},
) => ({
  headers: new Headers({ host: 'shop.example.test', ...overrides.headers }),
  method: overrides.method ?? 'GET',
  rawPath: overrides.rawPath ?? '/cs',
  rawQuery: overrides.rawQuery ?? '',
});
