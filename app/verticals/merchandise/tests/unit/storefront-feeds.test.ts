import {
  FEED_NAMES,
  FeedRunSchema,
  FeedSettingsSchema,
  RecordFeedRunCommandSchema,
  defaultFeedSettings,
} from '@app/merchandise-storefront-contracts/feed-settings';
import type { FeedRun } from '@app/merchandise-storefront-contracts/feed-settings';
import {
  StorefrontPublicRecordsRequestSchema,
  StorefrontRecordsRequestSchema,
} from '@app/merchandise-storefront-contracts/storefront-records';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ManageCatalogPayloadSchema } from '../../shared/actions/apply-command.ts';
import { assertCommandAllowed } from '../../shared/actions/command-guard.ts';
import { ConfigureFeedSettingsCommandSchema, nextFeedRunAt } from '../../shared/domain/feed-administration.ts';

const target = {
  feed: 'google.xml',
  marketId: '50000000-0000-4000-8000-000000000001',
  storefrontAppId: 'akros-storefront',
} as const;
const accepts = (settings: Schema.Json) =>
  Option.isSome(
    Schema.decodeUnknownOption(ManageCatalogPayloadSchema)({
      command: { _tag: 'ConfigureFeedSettings', ...target, settings },
      expectedRevision: 0,
    }),
  );

it('defaults to what the feeds do today: on, everything in, the shop path as category, akros.cz links', () => {
  expect(FEED_NAMES).toEqual(['google.xml', 'heureka.xml', 'zbozi.xml']);
  expect(defaultFeedSettings('akros-storefront')).toEqual({
    active: true,
    categoryMapping: [],
    excludedItems: [],
    refreshMinutes: 15,
    sourceDomain: 'public',
  });
  expect(defaultFeedSettings('sroubshop-storefront').sourceDomain).toBe('environment');
  expect(Schema.is(FeedSettingsSchema)(defaultFeedSettings('akros-storefront'))).toBe(true);
});

it('accepts one named setting and refuses an interval, a domain or a list outside the rules', () => {
  expect(accepts({ active: false })).toBe(true);
  expect(accepts({ refreshMinutes: 15 })).toBe(true);
  expect(accepts({ refreshMinutes: 1440 })).toBe(true);
  expect(accepts({ sourceDomain: 'environment' })).toBe(true);
  expect(accepts({ excludedItems: [{ productId: 'p' }, { productId: 'p', variantId: 'v' }] })).toBe(true);
  expect(accepts({ categoryMapping: [{ categoryId: 'c', channelCategory: '632' }] })).toBe(true);
  for (const refused of [
    {},
    { refreshMinutes: 14 },
    { refreshMinutes: 1441 },
    { refreshMinutes: 15.5 },
    { sourceDomain: 'https://evil.example' },
    { excludedItems: [{ productId: 'p' }, { productId: 'p' }] },
    { categoryMapping: [{ categoryId: 'c', channelCategory: ' ' }] },
    { categoryMapping: [{ categoryId: 'c', channelCategory: 'a\u0001b' }] },
    {
      categoryMapping: [
        { categoryId: 'c', channelCategory: '1' },
        { categoryId: 'c', channelCategory: '2' },
      ],
    },
  ]) {
    expect(accepts(refused), JSON.stringify(refused)).toBe(false);
  }
});

const problem = { name: 'Šroub', productId: 'p', reason: 'NO_PUBLIC_PRICE' };
const run = {
  counts: { excluded: 0, offers: 1, problems: 1, products: 2 },
  finishedAt: '2027-01-01T10:01:00.000Z',
  problems: [problem],
  result: 'SUCCEEDED',
  startedAt: '2027-01-01T10:00:00.000Z',
};
const acceptsRun = (value: Schema.Json) => Option.isSome(Schema.decodeUnknownOption(FeedRunSchema)(value));

it('keeps a reported run bounded and consistent', () => {
  expect(acceptsRun(run)).toBe(true);
  expect(acceptsRun({ ...run, notes: ['SETTINGS_NOT_VALID', 'SOURCE_DOMAIN_NOT_APPROVED'] })).toBe(true);
  expect(acceptsRun({ ...run, finishedAt: '2027-01-01T09:00:00.000Z' })).toBe(false);
  expect(acceptsRun({ ...run, counts: { ...run.counts, problems: 0 } })).toBe(false);
  const problems = Array.from({ length: 101 }, () => problem);
  expect(acceptsRun({ ...run, counts: { ...run.counts, problems: 101 }, problems })).toBe(false);
});

const at = DateTime.makeUnsafe;
const dueAt = (active: boolean, startedAt?: string, requestedAt?: string, result: FeedRun['result'] = 'SUCCEEDED') =>
  nextFeedRunAt(
    { active, refreshMinutes: 30 },
    startedAt === undefined ? undefined : { result, startedAt: at(startedAt) },
    requestedAt === undefined ? undefined : at(requestedAt),
  ).pipe(Option.map(DateTime.formatIso), Option.getOrUndefined);

it('is due after its interval, at once when staff asked since the last run, and never while inactive', () => {
  const started = '2027-01-01T10:00:00.000Z';
  const asked = '2027-01-01T10:05:00.000Z';
  expect(dueAt(true, started)).toBe('2027-01-01T10:30:00.000Z');
  expect(dueAt(true, started, asked)).toBe(asked);
  expect(dueAt(true, started, '2027-01-01T09:59:00.000Z')).toBe('2027-01-01T10:30:00.000Z');
  expect(dueAt(true)).toBeUndefined();
  expect(dueAt(false, started, asked)).toBeUndefined();
});

it('names no time after a failed run, which the storefront retries sooner than the interval, unless staff asked since', () => {
  const started = '2027-01-01T10:00:00.000Z';
  const asked = '2027-01-01T10:05:00.000Z';
  expect(dueAt(true, started, undefined, 'FAILED')).toBeUndefined();
  expect(dueAt(true, started, '2027-01-01T09:59:00.000Z', 'FAILED')).toBeUndefined();
  expect(dueAt(true, started, asked, 'FAILED')).toBe(asked);
});

it.effect('keeps settings to people and run records to the storefront relay', () =>
  Effect.gen(function* feedCommandGuard() {
    yield* assertCommandAllowed('human', 'ConfigureFeedSettings');
    yield* assertCommandAllowed('human', 'RequestFeedRun');
    yield* assertCommandAllowed('non_human', 'RecordFeedRun');
    yield* Effect.flip(assertCommandAllowed('non_human', 'ConfigureFeedSettings'));
    yield* Effect.flip(assertCommandAllowed('non_human', 'RequestFeedRun'));
    yield* Effect.flip(assertCommandAllowed('human', 'RecordFeedRun'));
    const command = yield* Schema.decodeUnknownEffect(RecordFeedRunCommandSchema)({
      _tag: 'RecordFeedRun',
      ...target,
      run,
    });
    expect(Schema.is(ManageCatalogPayloadSchema)({ command, expectedRevision: 0 })).toBe(false);
    expect(Schema.is(ConfigureFeedSettingsCommandSchema)(command)).toBe(false);
  }),
);

it('keeps the feed view of a storefront read instead of dropping it into a catalog read', () => {
  const view = {
    storefront: true,
    storefrontFeeds: { marketId: target.marketId, storefrontAppId: target.storefrontAppId },
  };
  for (const schema of [StorefrontRecordsRequestSchema, StorefrontPublicRecordsRequestSchema]) {
    expect(Option.getOrUndefined(Schema.decodeUnknownOption(schema)({ view }))).toEqual({ view });
  }
});
