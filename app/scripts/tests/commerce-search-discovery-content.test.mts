import { randomUUID } from 'node:crypto';

import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { seedDiscoveryContent } from '../integration/support/commerce-search-discovery-content.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';

const compositionRevision = 'b'.repeat(64);
const target = { kind: 'TENANT' };
const language = 'cs-CZ';
const unit = (kind: string, title: string, position: number, useKey?: string) => {
  const contentId = randomUUID();
  const variantId = randomUUID();
  const revisionId = randomUUID();
  const ids = { contentId, revisionId, variantId };
  const document = { blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], type: 'paragraph' }], title };
  const steps = [
    { action: 'create-content', body: { internalName: title, kind }, reply: { contentId, version: 1 } },
    {
      action: 'create-variant',
      body: { contentId, language, scope: target },
      reply: { contentId, publicationVersion: 0, variantId },
    },
    { action: 'save-revision', body: { contentId, document, variantId }, reply: { ...ids, sequence: 1 } },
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
const page = unit('PAGE', 'Horní hrnek průvodce', 1, 'discovery-mug-guide');
const article = unit('ARTICLE', 'Horní hrnek novinky', 3, 'discovery-mug-news');
const hidden = unit('PAGE', 'Horní hrnek tajný', 5);
const steps = [...page.steps, ...article.steps, ...hidden.steps];
const exercise = (override?: { at: number; patch: object }) => {
  const calls: { body: Schema.Json; headers: Headers; method: string; url: string }[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const index = calls.length;
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text());
    calls.push({ body, headers: request.headers, method: request.method, url: request.url });
    const reply = steps[index]?.reply;
    return Response.json(override?.at === index ? { ...reply, ...override.patch } : reply);
  };
  let signatures = 0;
  const seed = seedDiscoveryContent({
    compositionRevision,
    ownerBaseUrl: (app) => `https://fixture.invalid/${app}-api`,
    signBuyer: (audience, legalEntity) =>
      Effect.sync(() => {
        signatures += 1;
        return Redacted.make(`Bearer ${audience}-${String(legalEntity)}-${signatures}`);
      }),
    tenantId: randomUUID(),
  }).pipe(Effect.provide(discoveryOwnerActionLayer), Effect.provideService(FetchHttpClient.Fetch, send));
  return { calls, seed };
};
describe('Guest Czech mug Content setup', () => {
  it.effect('publishes three subjectless tenant revisions but selects only the guide and news', () =>
    Effect.gen(function* verify() {
      const { calls, seed } = exercise();
      expect(yield* seed).toStrictEqual({ article: article.expected, hidden: hidden.expected, page: page.expected });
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
        [13, { extra: true }],
      ] as const) {
        const { calls, seed } = exercise({ at, patch });
        expect((yield* Effect.flip(seed)).message).toContain(`Discovery fixture ${steps[at]?.action}:`);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});
