import { PublishedContentSetResponseSchema } from '@app/content-contracts/published-content-set';
import type { PublishedContentSetCursor } from '@app/content-contracts/published-content-set';
import type { ContentScope } from '@app/content-contracts/scope';
import { DateTime, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { createHash, randomUUID } from 'node:crypto';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { PUBLISHED_ANSWER_MAX_BYTES } from '../../src/api/published-documents.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import type { ContentResponse } from '../support/production-http.fixture.ts';
import { publishedTenant } from '../support/published.fixture.ts';

/*
 * The published set and the change feed of #1460 over the module's production HTTP assembly: keyset pages, the
 * completeness proof and its limits, and what of the Tenant's changes each context is told.
 */

const sha256 = (value: string) => createHash('sha256').update(value, 'utf-8').digest('hex');
const text = (title: string, ...blocks: readonly object[]) => ({
  blocks: blocks.length === 0 ? [paragraph('p', words(title))] : blocks,
  title,
});
const statusOf = ({ status }: ContentResponse) => status;

describe('the published set and change feed over the production HTTP assembly', () => {
  it.live(
    '1460-R4 pages every determined use in key order and proves it complete only on the last page',
    () =>
      Effect.gen(function* pages() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { askSet, editor, newVariant, publishedVariant, select, set, tenantId, withdraw } = content;
        const asset = { moduleId: 'core.media', resourceId: randomUUID(), resourceType: 'core.media.asset', tenantId };
        const block = yield* publishedVariant(
          'NAMED_BLOCK',
          text('Block', { assetRef: asset, blockId: 'photo', type: 'mediaPlacement' }),
        );
        const page = yield* publishedVariant(
          'PAGE',
          text('Page', paragraph('p', linkTo(toUrl('https://example.org/x'))), {
            blockId: 'b',
            blockVariantRef: content.variantRef(block.variantId),
            type: 'blockReference',
          }),
        );
        const gone = yield* publishedVariant('PAGE', text('Gone'));
        const draft = yield* newVariant('PAGE');
        const german = yield* publishedVariant('PAGE', text('Seite'), { language: 'de' });
        yield* select(page, { useKey: 'alpha' });
        yield* select(german, { language: 'de', useKey: 'alpha' });
        yield* select(draft, { useKey: 'beta' });
        yield* select(gone, { useKey: 'delta' });
        yield* select('NONE', { useKey: 'gamma' });
        // A removed determination is no entry, and another target's determination is not this context's.
        yield* select(page, { useKey: 'removed' });
        yield* select('UNSET', { expectedVersion: 1, useKey: 'removed' });
        yield* select('NONE', { target: { channel: 'B2C', kind: 'CHANNEL' }, useKey: 'channel-only' });
        yield* withdraw(gone);

        const whole = yield* set({ context: {} });
        expect(whole.entries).toEqual([
          {
            contentId: page.contentId,
            dependencies: {
              assetRefs: [asset],
              blockVariantIds: [block.variantId],
              hostKeys: [sha256('example.org')],
              linkedTargets: [],
            },
            language: 'cs',
            outcome: 'PUBLISHED',
            revisionId: page.revisionId,
            use: { useKey: 'alpha' },
            variantId: page.variantId,
          },
          expect.objectContaining({ language: 'de', outcome: 'PUBLISHED', revisionId: german.revisionId }),
          {
            contentId: draft.contentId,
            language: 'cs',
            outcome: 'SELECTED_NOT_PUBLISHED',
            use: { useKey: 'beta' },
            variantId: draft.variantId,
          },
          expect.objectContaining({ outcome: 'SELECTED_WITHDRAWN', use: { useKey: 'delta' } }),
          { language: 'cs', outcome: 'NO_SELECTION', use: { useKey: 'gamma' } },
        ]);
        expect(whole.traversalFinished).toBe(true);
        expect(whole).not.toHaveProperty('nextCursor');
        const proof = whole.completeness ?? expect.unreachable('no completeness');
        expect(proof.ownerRevision).toBe(`commerce.content.published:v1:position:${whole.changePosition}`);
        expect(proof.scope).toEqual({
          kind: 'EXACT_PREDICATE',
          predicateRef: 'commerce.content.published:v1|TENANT|||*|*',
        });
        expect(DateTime.toEpochMillis(proof.observedAt)).toBeGreaterThan(0);

        const first = yield* set({ context: {}, limit: 2 });
        const cursor = first.nextCursor ?? expect.unreachable('no cursor');
        expect(first.entries).toEqual(whole.entries.slice(0, 2));
        expect(first.traversalFinished).toBe(false);
        expect(first).not.toHaveProperty('completeness');
        const second = yield* set({ context: {}, cursor, limit: 2 });
        const third = yield* set({ context: {}, cursor: second.nextCursor, limit: 2 });
        expect([...second.entries, ...third.entries]).toEqual(whole.entries.slice(2));
        expect(third.completeness?.ownerRevision).toBe(proof.ownerRevision);

        expect((yield* set({ context: {}, language: 'de' })).entries).toHaveLength(1);
        const alpha = yield* set({ context: {}, useKey: 'alpha' });
        expect(alpha.entries.map(({ language }) => language)).toEqual(['cs', 'de']);
        expect(alpha.completeness?.scope.predicateRef).toBe('commerce.content.published:v1|TENANT|||*|alpha');
        // Staff may read another context; its exact target has its own set.
        expect((yield* set({ context: { channel: 'B2C' } }, editor)).entries).toEqual([
          { language: 'cs', outcome: 'NO_SELECTION', use: { useKey: 'channel-only' } },
        ]);

        // A cursor proves nothing about any other set, and a page is bounded.
        const refused = yield* Effect.all(
          [
            askSet({ context: {}, cursor, language: 'de' }),
            askSet({ context: { channel: 'B2C' }, cursor }, editor),
            askSet({ context: {}, limit: 101 }),
          ],
          { concurrency: 1 },
        );
        expect(refused.map(statusOf)).toEqual([422, 422, 400]);

        // One change between the first and the last page, and no proof is issued.
        const started = yield* set({ context: {}, limit: 4 });
        yield* select('NONE', { useKey: 'later' });
        const finished = yield* set({ context: {}, cursor: started.nextCursor });
        expect(finished.traversalFinished).toBe(true);
        expect(finished).not.toHaveProperty('completeness');
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R4 bounds a page by what it answers, also when many uses repeat the same dependencies',
    () =>
      Effect.gen(function* repeated() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { askSet, publishedVariant, select, tenantId, variantRef } = content;
        // The worst case: twenty named blocks of 400 media placements each on one page, and the page chosen for many
        // uses. Each text is read once, but every entry states all 8000 assets again.
        const photos = (block: number) =>
          Array.from({ length: 400 }, (_ignored, index) => ({
            assetRef: {
              moduleId: 'core.media',
              resourceId: `00000000-0000-4000-8000-${String(block * 1000 + index).padStart(12, '0')}`,
              resourceType: 'core.media.asset',
              tenantId,
            },
            blockId: `photo-${index}`,
            type: 'mediaPlacement',
          }));
        const blocks = yield* Effect.forEach(
          Array.from({ length: 20 }, (_ignored, index) => index),
          (index) => publishedVariant('NAMED_BLOCK', text('Photos', ...photos(index))),
          { concurrency: 4 },
        );
        const page = yield* publishedVariant('PAGE', {
          blocks: blocks.map((block, index) => ({
            blockId: `place-${index}`,
            blockVariantRef: variantRef(block.variantId),
            type: 'blockReference',
          })),
          title: 'All photos',
        });
        const useKeys = Array.from({ length: 10 }, (_ignored, index) => `use-${index}`);
        yield* Effect.forEach(useKeys, (useKey) => select(page, { useKey }), { concurrency: 1 });

        const seen: string[] = [];
        let cursor: PublishedContentSetCursor | undefined;
        let finished = false;
        while (!finished) {
          const response = yield* askSet(cursor === undefined ? { context: {} } : { context: {}, cursor });
          expect(response.status).toBe(200);
          expect(Buffer.byteLength(response.text)).toBeLessThan(PUBLISHED_ANSWER_MAX_BYTES + 4096);
          const answer = yield* acceptedBody(PublishedContentSetResponseSchema, response);
          for (const entry of answer.entries) {
            expect(entry.outcome === 'PUBLISHED' ? entry.dependencies.assetRefs : []).toHaveLength(8000);
            seen.push(entry.use.useKey);
          }
          cursor = answer.nextCursor;
          finished = answer.traversalFinished;
          expect(answer.completeness === undefined).toBe(!finished);
        }
        expect(seen).toEqual(useKeys);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    300_000,
  );

  it.live(
    '1460-R4/R5 never splits one use key wrongly: every language and product of it is paged once, under its subject',
    () =>
      Effect.gen(function* oneUseKey() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { changes, publishedVariant, select, set, tenantId } = content;
        const product = (resourceId: string) => ({
          moduleId: 'commerce.catalog',
          resourceId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        });
        const useKey = 'product-guide';
        const first = product('00000000-0000-4000-8000-00000000000a');
        const second = product('00000000-0000-4000-8000-00000000000b');
        const guide = yield* publishedVariant(
          'MARKETING_COPY',
          text('Guide', { blockId: 'copy', headline: 'Guide', type: 'marketing' }),
          { subject: first },
        );
        yield* select(guide, { subject: first, useKey });
        yield* select('NONE', { language: 'de', subject: first, useKey });
        yield* select('NONE', { subject: second, useKey });
        yield* select('NONE', { language: 'de', subject: second, useKey });
        yield* select('NONE', { useKey });
        yield* select('NONE', { language: 'de', useKey });
        const keys = [
          { language: 'cs', use: { useKey } },
          { language: 'de', use: { useKey } },
          { language: 'cs', use: { subject: first, useKey } },
          { language: 'de', use: { subject: first, useKey } },
          { language: 'cs', use: { subject: second, useKey } },
          { language: 'de', use: { subject: second, useKey } },
        ];

        const paged: unknown[] = [];
        let cursor: PublishedContentSetCursor | undefined;
        let finished = false;
        while (!finished) {
          const page = yield* set(cursor === undefined ? { context: {}, limit: 1 } : { context: {}, cursor, limit: 1 });
          paged.push(...page.entries.map(({ language, use }) => ({ language, use })));
          cursor = page.nextCursor;
          finished = page.traversalFinished;
          expect(paged.length).toBeLessThanOrEqual(keys.length);
        }
        expect(paged).toEqual(keys);
        expect((yield* set({ context: {} })).entries).toContainEqual(
          expect.objectContaining({ outcome: 'PUBLISHED', use: { subject: first, useKey } }),
        );

        // A change of a determination names the product it is about, so the entry it invalidates can be told apart.
        const selected = (yield* changes({ after: 0, context: {} })).changes.flatMap((change) =>
          change.kind === 'SELECTION_CHANGED' ? [{ language: change.language, use: change.use }] : [],
        );
        expect(selected).toEqual([keys[2], keys[3], keys[4], keys[5], keys[0], keys[1]]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R6 tells each context the changes that can concern it, as ids and keys, and passes the others',
    () =>
      Effect.gen(function* feed() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { askChanges, changes, decideHost, editor, publishedVariant, select, withdraw } = content;
        const channel: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };
        const tenantWide = yield* publishedVariant('PAGE', text('Tenant text'));
        const forChannel = yield* publishedVariant('PAGE', text('Channel text'), { scope: channel });
        const otherChannel = yield* publishedVariant('PAGE', text('Business text'), {
          scope: { channel: 'B2B', kind: 'CHANNEL' },
        });
        yield* select(tenantWide, { useKey: 'about-us' });
        yield* select(forChannel, { target: channel, useKey: 'about-us' });
        yield* decideHost('refused.example', false);
        yield* withdraw(tenantWide);

        const told = (context: { readonly channel?: 'B2B' | 'B2C' }, principal = editor) =>
          changes({ after: 0, context }, principal).pipe(
            Effect.map((answer) => ({
              ...answer,
              summary: answer.changes.map((change) => {
                if (change.kind === 'EXTERNAL_DOMAIN_CHANGED') {
                  return 'host';
                }
                return change.kind === 'SELECTION_CHANGED'
                  ? `selected ${change.target.kind}`
                  : `${change.kind === 'PUBLICATION_CHANGED' ? 'publication' : 'binding'} ${change.variantId}`;
              }),
            })),
          );
        const tenant = yield* told({}, content.storefront);
        expect(tenant.summary).toEqual([
          `publication ${tenantWide.variantId}`,
          'selected TENANT',
          'host',
          `publication ${tenantWide.variantId}`,
        ]);
        expect((yield* told({ channel: 'B2C' })).summary).toEqual([
          `publication ${tenantWide.variantId}`,
          `publication ${forChannel.variantId}`,
          'selected CHANNEL',
          'host',
          `publication ${tenantWide.variantId}`,
        ]);
        expect((yield* told({ channel: 'B2B' })).summary).toEqual([
          `publication ${tenantWide.variantId}`,
          `publication ${otherChannel.variantId}`,
          'host',
          `publication ${tenantWide.variantId}`,
        ]);

        // Ids, keys and positions only: no title, no note and no host name, refused or not.
        const raw = (yield* askChanges({ after: 0, context: {} })).text;
        expect(raw).not.toContain('text');
        expect(raw).not.toContain('refused.example');
        expect(tenant.changes).toContainEqual({
          changePosition: expect.any(Number),
          hostKey: sha256('refused.example'),
          kind: 'EXTERNAL_DOMAIN_CHANGED',
        });
        expect(tenant.changes).toContainEqual({
          changePosition: expect.any(Number),
          contentId: tenantWide.contentId,
          kind: 'SELECTION_CHANGED',
          language: 'cs',
          target: { kind: 'TENANT' },
          use: { useKey: 'about-us' },
          variantId: tenantWide.variantId,
        });

        // Following `nextPosition` page by page tells the same changes once, past everything left out.
        let after = 0;
        const paged: unknown[] = [];
        let complete = false;
        while (!complete) {
          const answer = yield* changes({ after, context: {}, limit: 1 });
          paged.push(...answer.changes);
          expect(answer.nextPosition).toBeGreaterThan(after);
          after = answer.nextPosition;
          ({ complete } = answer);
        }
        expect(paged).toEqual(tenant.changes);
        expect(after).toBe(tenant.nextPosition);
        expect(yield* changes({ after, context: {} })).toEqual({ changes: [], complete: true, nextPosition: after });
        // A range that ends in changes of another context is passed whole, not read again and again.
        yield* publishedVariant('PAGE', text('Later business text'), { scope: { channel: 'B2B', kind: 'CHANNEL' } });
        const passed = yield* changes({ after, context: {} });
        expect(passed).toMatchObject({ changes: [], complete: true });
        expect(passed.nextPosition).toBeGreaterThan(after);
        after = passed.nextPosition;

        const refused = yield* Effect.all(
          [askChanges({ after: after + 1, context: {} }), askChanges({ after: 0, context: {}, limit: 501 })],
          { concurrency: 1 },
        );
        expect(refused.map(statusOf)).toEqual([409, 400]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
