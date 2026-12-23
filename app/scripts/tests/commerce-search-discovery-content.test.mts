import { randomUUID } from 'node:crypto';

import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import {
  seedDiscoveryContent,
  seedDiscoverySecondPage,
  seedDiscoveryScopedPages,
  startDiscoveryPublication,
} from '../integration/support/commerce-search-discovery-content.mts';
import { StorefrontApplicationIdSchema } from '../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { discoveryLimitCorpus } from '../integration/support/commerce-search-discovery-expected.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';

const compositionRevision = 'b'.repeat(64);
const target = { kind: 'TENANT' };
const language = 'cs-CZ';
const saveRevision = 'save-revision';
const unit = (kind: string, title: string, position: number, useKey?: string, internalName = title) => {
  const contentId = randomUUID();
  const variantId = randomUUID();
  const revisionId = randomUUID();
  const ids = { contentId, revisionId, variantId };
  const document = { blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], type: 'paragraph' }], title };
  const steps = [
    { action: 'create-content', body: { internalName, kind }, reply: { contentId, version: 1 } },
    {
      action: 'create-variant',
      body: { contentId, language, scope: target },
      reply: { contentId, publicationVersion: 0, variantId },
    },
    { action: saveRevision, body: { contentId, document, variantId }, reply: { ...ids, sequence: 1 } },
    {
      action: 'publish-revision',
      body: { ...ids, expectedPublicationVersion: 0 },
      reply: { ...ids, changePosition: position, publicationVersion: 1 },
    },
    ...(useKey === undefined
      ? []
      : [
          {
            action: 'change-selection',
            body: { choice: 'VARIANT', expectedVersion: 0, language, target, use: { useKey }, variantId },
            reply: { changePosition: position + 1, version: 1 },
          },
        ]),
  ];
  return { expected: useKey === undefined ? ids : { ...ids, useKey }, steps };
};
const page = unit('PAGE', 'Horní hrnek průvodce', 1, 'discovery-mug-guide', 'Redakčníkartotéka');
const draftRevisionId = randomUUID();
const draftTitle = 'Rozpracovaná zirkonelka';
const draft = {
  action: saveRevision,
  body: {
    contentId: page.expected.contentId,
    document: {
      blocks: [{ blockId: 'body', spans: [{ text: draftTitle, type: 'text' }], type: 'paragraph' }],
      title: draftTitle,
    },
    expectedHeadRevisionId: page.expected.revisionId,
    variantId: page.expected.variantId,
  },
  reply: {
    contentId: page.expected.contentId,
    revisionId: draftRevisionId,
    sequence: 2,
    variantId: page.expected.variantId,
  },
};
const article = unit('ARTICLE', 'Horní hrnek novinky', 3, 'discovery-mug-news');
const hidden = unit('PAGE', 'Horní hrnek tajný', 5);
const limits = discoveryLimitCorpus.content.map(({ title, useKey }, index) =>
  unit('PAGE', title, 6 + index * 2, useKey),
);
const steps = [...page.steps, draft, ...article.steps, ...hidden.steps, ...limits.flatMap((limit) => limit.steps)];
const exercise = (
  override?: { at: number; patch: object },
  receipts: readonly { readonly reply: object }[] = steps,
) => {
  const calls: { body: Schema.Json; headers: Headers; method: string; url: string }[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const index = calls.length;
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text());
    calls.push({ body, headers: request.headers, method: request.method, url: request.url });
    const reply = receipts[index]?.reply;
    return Response.json(override?.at === index ? { ...reply, ...override.patch } : reply);
  };
  let signatures = 0;
  const access: Parameters<typeof seedDiscoveryContent>[0] = {
    compositionRevision,
    ownerBaseUrl: (app) => `https://fixture.invalid/${app}-api`,
    signBuyer: (audience, legalEntity) =>
      Effect.sync(() => {
        signatures += 1;
        return Redacted.make(`Bearer ${audience}-${String(legalEntity)}-${signatures}`);
      }),
    tenantId: randomUUID(),
  };
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.provide(discoveryOwnerActionLayer), Effect.provideService(FetchHttpClient.Fetch, send));
  return {
    calls,
    run,
    scoped: run(seedDiscoveryScopedPages(access, StorefrontApplicationIdSchema.make('east'))),
    second: run(seedDiscoverySecondPage(access)),
    seed: run(seedDiscoveryContent(access)),
    start: run(startDiscoveryPublication(access)),
  };
};
describe('Guest Czech mug Content setup', () => {
  it.effect('writes three independent same-use determinations against the exact published variants', () =>
    Effect.gen(function* regionalPages() {
      const uses = ['centrala', 'obchod', 'vychod'].map((suffix, index) =>
        unit('ARTICLE', `Keramika region ${suffix}`, 2 * index + 1, 'discovery-regional-news'),
      );
      const { calls, scoped } = exercise(
        undefined,
        uses.flatMap(({ steps: actions }) => actions),
      );
      const pages = yield* scoped;
      expect(pages.map(({ page: published }) => published)).toStrictEqual(uses.map(({ expected }) => expected));
      const scopes = [
        target,
        { channel: 'B2C', kind: 'CHANNEL' },
        { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'east' },
      ];
      for (const [index, { expected }] of uses.entries()) {
        expect(calls[index * 5 + 1]?.body).toStrictEqual({
          contentId: expected.contentId,
          language,
          scope: scopes[index],
        });
        expect(calls[index * 5 + 4]?.body).toStrictEqual({
          choice: 'VARIANT',
          expectedVersion: 0,
          language,
          target: scopes[index],
          use: { useKey: 'discovery-regional-news' },
          variantId: expected.variantId,
        });
      }
    }),
  );
  const secondPage = unit('PAGE', 'Horní hrnek průvodce', 1, 'discovery-mug-guide');
  it.effect('publishes and selects only the second tenant guide without a successor draft', () =>
    Effect.gen(function* secondGuide() {
      const { calls, second } = exercise(undefined, secondPage.steps);
      expect(yield* second).toStrictEqual(secondPage.expected);
      expect(calls.map(({ body, url }) => ({ body, url }))).toStrictEqual(
        secondPage.steps.map(({ action, body }) => ({
          body,
          url: `https://fixture.invalid/content-api/content/actions/${action}`,
        })),
      );
    }),
  );
  it.effect('rejects a second tenant selection that does not advance publication', () =>
    Effect.gen(function* staleSelection() {
      const { second } = exercise({ at: 4, patch: { changePosition: 1 } }, secondPage.steps);
      expect((yield* Effect.flip(second)).message).toContain('Discovery fixture change-selection:');
    }),
  );
  it.effect('selects the guide, news and ordered limit pages while leaving the secret page unselected', () =>
    Effect.gen(function* verify() {
      const { calls, seed } = exercise();
      expect(yield* seed).toStrictEqual({
        article: article.expected,
        draftRevisionId,
        hidden: hidden.expected,
        limits: limits.map(({ expected }) => expected),
        page: page.expected,
      });
      expect(calls.map(({ body, method, url }) => ({ body, method, url }))).toStrictEqual(
        steps.map(({ action, body }) => ({
          body,
          method: 'POST',
          url: `https://fixture.invalid/content-api/content/actions/${action}`,
        })),
      );
      for (const [index, { headers }] of calls.entries()) {
        expect(headers.get('authorization')).toBe(`Bearer content-false-${index + 1}`);
        expect(headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
      }
      for (const name of ['idempotency-key', 'x-correlation-id']) {
        const values = new Set(calls.map(({ headers }) => headers.get(name)));
        expect(values.has(null)).toBe(false);
        expect(values.size).toBe(calls.length);
      }
    }),
  );
  it.effect('rejects a draft sharing a revision with another publication', () =>
    Effect.gen(function* duplicateDraft() {
      const { seed } = exercise({ at: 5, patch: { revisionId: article.expected.revisionId } });
      expect((yield* Effect.flip(seed)).message).toContain('duplicate content identity');
    }),
  );
  it.effect('rejects a limit page reusing an identity from the hidden page even when its receipts agree', () =>
    Effect.gen(function* duplicate() {
      for (const field of ['contentId', 'variantId', 'revisionId'] as const) {
        const receipts = steps.map((step, index) => {
          if (index < steps.length - 5 || !(field in step.reply)) {
            return step;
          }
          return { ...step, reply: { ...step.reply, [field]: hidden.expected[field] } };
        });
        const { seed } = exercise(undefined, receipts);
        expect((yield* Effect.flip(seed)).message).toContain('duplicate content identity');
      }
    }),
  );
  it.effect('stops at a wrong identity, noninitial version, unchanged action or excess wire field', () =>
    Effect.gen(function* reject() {
      for (const [at, patch] of [
        [0, { version: 2 }],
        [1, { contentId: randomUUID() }],
        [1, { publicationVersion: 1 }],
        [2, { variantId: randomUUID() }],
        [2, { sequence: 2 }],
        [3, { revisionId: randomUUID() }],
        [3, { publicationVersion: 2 }],
        [3, { changePosition: 0 }],
        [4, { version: 2 }],
        [4, { changePosition: 0 }],
        [5, { contentId: randomUUID() }],
        [5, { variantId: randomUUID() }],
        [5, { sequence: 1 }],
        [5, { revisionId: page.expected.revisionId }],
        [14, { extra: true }],
      ] as const) {
        const { calls, seed } = exercise({ at, patch });
        expect((yield* Effect.flip(seed)).message).toContain(`Discovery fixture ${steps[at]?.action}:`);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});

describe('Staged Czech glaze publication', () => {
  const glaze = unit('PAGE', 'Glazurování', 11, 'discovery-glaze-notes');
  const { contentId, revisionId, variantId } = glaze.expected;
  const successor = randomUUID();
  const title = 'Malachitováglazura';
  const stages = [
    ...glaze.steps,
    {
      action: saveRevision,
      body: {
        contentId,
        document: { blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], type: 'paragraph' }], title },
        expectedHeadRevisionId: revisionId,
        variantId,
      },
      reply: { contentId, revisionId: successor, sequence: 2, variantId },
    },
    {
      action: 'withdraw-publication',
      body: { contentId, expectedPublicationVersion: 1, variantId },
      reply: { changePosition: 15, contentId, publicationVersion: 2, revisionId, variantId },
    },
  ];
  it.effect('defers selection and withdrawal and withdraws the published revision, not the successor', () =>
    Effect.gen(function* staged() {
      const { calls, run, start } = exercise(undefined, stages);
      const { select, ...published } = yield* start;
      expect(published).toStrictEqual(glaze.expected);
      expect(calls).toHaveLength(4);
      const selected = yield* run(select);
      expect(selected.draftRevisionId).toBe(successor);
      expect(calls).toHaveLength(6);
      yield* run(selected.withdraw);
      expect(calls.map(({ body, method, url }) => ({ body, method, url }))).toStrictEqual(
        stages.map(({ action, body }) => ({
          body,
          method: 'POST',
          url: `https://fixture.invalid/content-api/content/actions/${action}`,
        })),
      );
    }),
  );
  it.effect('refuses invalid or stale positions, mismatched revisions and private excess fields', () =>
    Effect.gen(function* refuse() {
      for (const [at, patch] of [
        [3, { changePosition: null }],
        [4, { changePosition: null }],
        [4, { changePosition: 11 }],
        [4, { changePosition: 10 }],
        [5, { revisionId }],
        [6, { contentId: randomUUID() }],
        [6, { variantId: randomUUID() }],
        [6, { revisionId: successor }],
        [6, { publicationVersion: 1 }],
        [6, { changePosition: null }],
        [6, { changePosition: 12 }],
        [6, { changePosition: 11 }],
        [6, { privateTitle: title }],
      ] as const) {
        const { calls, run, start } = exercise({ at, patch }, stages);
        const failure = yield* Effect.flip(
          run(
            Effect.gen(function* lifecycle() {
              const published = yield* start;
              const selected = yield* published.select;
              yield* selected.withdraw;
            }),
          ),
        );
        expect(String(failure)).toContain(`Discovery fixture ${stages[at]?.action}:`);
        expect(String(failure)).not.toContain(title);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});
