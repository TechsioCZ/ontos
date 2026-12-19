import { DateTime, Schema } from 'effect';

import { FeedContextSchema, SitemapContextSchema } from '../../../src/domain/context.ts';
import type { FeedContext, SitemapContext } from '../../../src/domain/context.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  GenerationSequenceSchema,
  InvalidationSequenceSchema,
  PublicationRevisionIdSchema,
  PublicationTargetIdSchema,
} from '../../../src/domain/identifiers.ts';
import type { SwitchInput } from '../../../src/domain/revisions.ts';

/** Test values only; none of them is an owner fact. */
export const application = {
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: '11111111-1111-4111-8111-111111111111',
} as const;
export const otherApplication = {
  storefrontAppId: 'shop-sk',
  storefrontApplicationId: '22222222-2222-4222-8222-222222222222',
} as const;
export const legalEntity = '33333333-3333-4333-8333-333333333333';

type EncodedFeedContext = typeof FeedContextSchema.Encoded;
type EncodedSitemapContext = typeof SitemapContextSchema.Encoded;

/** The wire form of a context; tests corrupt it on purpose to prove refusals. */
export const encodedFeedContext = (override: Partial<EncodedFeedContext> = {}): EncodedFeedContext => ({
  _tag: 'FeedContext',
  application,
  audience: 'PUBLIC',
  channel: 'B2C',
  commercial: { currency: 'CZK', marketId: 'cz-market', sellingLegalEntityId: legalEntity },
  language: 'cs',
  output: 'HEUREKA',
  ...override,
});

export const encodedSitemapContext = (override: Partial<EncodedSitemapContext> = {}): EncodedSitemapContext => ({
  _tag: 'SitemapContext',
  application,
  audience: 'PUBLIC',
  channel: 'B2C',
  siteArea: { host: 'obchod.cz', pathPrefix: '/' },
  ...override,
});

export const feedContext = (override: Partial<EncodedFeedContext> = {}): FeedContext =>
  Schema.decodeUnknownSync(FeedContextSchema)(encodedFeedContext(override));

export const sitemapContext = (override: Partial<EncodedSitemapContext> = {}): SitemapContext =>
  Schema.decodeUnknownSync(SitemapContextSchema)(encodedSitemapContext(override));

/** Wire data that violates a schema on purpose, to prove the validator refuses it. */
export const malformed = Schema.decodeUnknownSync(Schema.Any);

export const target = PublicationTargetIdSchema.make('44444444-4444-4444-8444-444444444444');
export const otherTarget = PublicationTargetIdSchema.make('55555555-5555-4555-8555-555555555555');
export const revisionA = PublicationRevisionIdSchema.make('66666666-6666-4666-8666-666666666666');
export const revisionB = PublicationRevisionIdSchema.make('77777777-7777-4777-8777-777777777777');

export const epoch = (value: number) => ActivationEpochSchema.make(value);
export const version = (value: number) => ConfigurationVersionSchema.make(value);
export const sequence = (value: number) => GenerationSequenceSchema.make(value);
export const invalidations = (value: number) => InvalidationSequenceSchema.make(value);

export const now = DateTime.makeUnsafe('2026-12-11T10:00:00Z');
export const later = DateTime.makeUnsafe('2026-12-11T11:00:00Z');
export const earlier = DateTime.makeUnsafe('2026-12-11T09:00:00Z');

/** A candidate that satisfies every condition, so a test changes exactly one thing. */
export const switchable = (): SwitchInput => ({
  candidate: {
    activationEpoch: epoch(1),
    artifactsComplete: true,
    completed: true,
    completeness: 'COMPLETE',
    configurationVersion: version(2),
    contextVerified: true,
    generationSequence: sequence(2),
    invalidationSequenceSeen: invalidations(0),
    revisionId: revisionB,
    validated: true,
    validUntil: later,
  },
  expectedPrevious: revisionA,
  now,
  published: { generationSequence: sequence(1), revisionId: revisionA },
  target: {
    currentConfigurationVersion: version(2),
    intent: { _tag: 'Active', epoch: epoch(1) },
    invalidationSequence: invalidations(0),
    registration: 'HELD',
  },
});
