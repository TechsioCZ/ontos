import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { nativeServices } from '../support/production-http.fixture.ts';
import { publishedTenant } from '../support/published.fixture.ts';
import type { PublishedTenant, Variant } from '../support/published.fixture.ts';
import { contentSignals, referenceConsumer } from '../support/reference-consumer.ts';

/*
 * Recovery of a consumer of published Content (#1460 R4-R6) over the production HTTP assembly: a reference consumer
 * asks as the storefront client, and receives the signals Content really wrote to its outbox, lost, repeated, late or
 * out of order. Delivery itself is Core's and is not exercised here.
 */

const text = (title: string, ...blocks: readonly object[]) => ({
  blocks: blocks.length === 0 ? [paragraph('p', words(title))] : blocks,
  title,
});
const linkTargets = <Target>(
  span: { readonly type: 'text' } | { readonly link: { readonly target: Target }; readonly type: 'link' },
): readonly Target[] => (span.type === 'link' ? [span.link.target] : []);
const titleOf = (served: { readonly title: string } | undefined) => served?.title;
const place = (content: PublishedTenant, variantId: string) => ({
  blockId: 'block',
  blockVariantRef: content.variantRef(variantId),
  type: 'blockReference',
});

/** A published page selected for one use. */
const selected = Effect.fnUntraced(function* selected(content: PublishedTenant, useKey: string, title: string) {
  const page = yield* content.publishedVariant('PAGE', text(title));
  yield* content.select(page, { useKey });
  return page;
});

/** Saves and publishes the next revision of a published page. */
const republish = Effect.fnUntraced(function* republish<Document>(
  content: PublishedTenant,
  page: Variant & { readonly revisionId: string },
  document: Document,
  publicationVersion = 1,
) {
  const revisionId = yield* content.save(page, document, page.revisionId);
  yield* content.publish(page, revisionId, publicationVersion);
  return { ...page, revisionId };
});

describe('recovery of a consumer of published Content', () => {
  it.live(
    '1460-S07/R4 starts from an empty store and recovers every signal it never got',
    () =>
      Effect.gen(function* lost() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const about = yield* selected(content, 'about-us', 'About');
        const delivery = yield* selected(content, 'delivery', 'Delivery');
        const consumer = referenceConsumer(content);

        // No id is known and no signal ever arrived.
        expect(yield* consumer.bootstrap()).toEqual({ proved: true });
        expect(titleOf(consumer.served('about-us'))).toBe('About');
        expect(titleOf(consumer.served('delivery'))).toBe('Delivery');

        // A publication, a withdrawal and a first selection, all of whose signals are lost.
        yield* republish(content, about, text('About 2'));
        yield* content.withdraw(delivery);
        yield* selected(content, 'contact', 'Contact');
        yield* consumer.sync(1);

        expect(titleOf(consumer.served('about-us'))).toBe('About 2');
        expect(consumer.served('delivery')).toBeUndefined();
        expect(titleOf(consumer.served('contact'))).toBe('Contact');

        const rebuilt = referenceConsumer(content);
        yield* rebuilt.bootstrap();
        for (const useKey of ['about-us', 'delivery', 'contact']) {
          expect(rebuilt.served(useKey)).toEqual(consumer.served(useKey));
        }
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-S05/S06/S12 duplicate, late and reordered signals revive nothing and add no second copy',
    () =>
      Effect.gen(function* disorder() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const page = yield* selected(content, 'about-us', 'Revision 2');
        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();
        yield* republish(content, page, text('Revision 3'));
        const published = yield* contentSignals(content);
        yield* content.withdraw(page, 2);
        const all = yield* contentSignals(content);
        const withdrawal = all.slice(published.length);
        expect(withdrawal.map(({ topic }) => topic)).toContain('commerce.content.publication-changed.v1');

        // The withdrawal arrives first, then every earlier publish signal, late, twice and backwards.
        for (const signal of [...withdrawal, ...published.toReversed(), ...published]) {
          yield* consumer.receive(signal);
          expect(consumer.served('about-us')).toBeUndefined();
        }
        expect(consumer.held()).toEqual(['about-us||cs']);
        // No signal states text, a title or a note: it can only ask the consumer to read again.
        for (const { payloadJson } of all) {
          expect(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(payloadJson)).not.toContain('Revision');
        }
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-S06/R5 reads again the product a selection signal names, and no use without that product',
    () =>
      Effect.gen(function* perProduct() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const subject = {
          moduleId: 'commerce.catalog' as const,
          resourceId: randomUUID(),
          resourceType: 'commerce.catalog.product' as const,
          tenantId: content.tenantId,
        };
        const useKey = 'product-guide';
        const guide = yield* content.publishedVariant(
          'MARKETING_COPY',
          text('Guide', { blockId: 'copy', headline: 'Guide', type: 'marketing' }),
          { subject },
        );
        yield* content.select(guide, { subject, useKey });
        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();
        expect(titleOf(consumer.served(useKey, 'cs', subject))).toBe('Guide');
        const before = yield* contentSignals(content);

        yield* content.select('NONE', { expectedVersion: 1, subject, useKey });
        for (const signal of (yield* contentSignals(content)).slice(before.length)) {
          yield* consumer.receive(signal);
        }

        expect(consumer.served(useKey, 'cs', subject)).toBeUndefined();
        expect(consumer.held()).toEqual([`${useKey}|commerce.catalog.product|${subject.resourceId}|cs`]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R5 loses no publication made while a traversal is under way, and proves nothing complete then',
    () =>
      Effect.gen(function* moving() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const alpha = yield* selected(content, 'alpha', 'Alpha');
        const beta = yield* selected(content, 'beta', 'Beta');
        yield* selected(content, 'gamma', 'Gamma');
        const consumer = referenceConsumer(content);

        const traversed = yield* consumer.bootstrap({
          // Behind the cursor: an entry already traversed changes, and one that sorts before it appears.
          between: Effect.fnUntraced(function* between(page) {
            if (page === 1) {
              yield* republish(content, alpha, text('Alpha 2'));
              yield* selected(content, 'aaa', 'Before the cursor');
            }
            if (page === 2) {
              yield* content.withdraw(beta);
            }
          }),
          limit: 1,
        });

        expect(traversed).toEqual({ proved: false });
        expect(['aaa', 'alpha', 'beta', 'gamma'].map((useKey) => titleOf(consumer.served(useKey)))).toEqual([
          'Before the cursor',
          'Alpha 2',
          undefined,
          'Gamma',
        ]);
        // Nothing moves during the next traversal, so it proves its set complete.
        expect(yield* consumer.bootstrap({ limit: 1 })).toEqual({ proved: true });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R4 an unfinished or unavailable traversal deletes nothing and serves nothing unconfirmed',
    () =>
      Effect.gen(function* partial() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { administrator, tenantId } = content;
        yield* selected(content, 'alpha', 'Alpha');
        const beta = yield* selected(content, 'beta', 'Beta');
        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();

        expect(yield* consumer.bootstrap({ limit: 1, pages: 1 })).toEqual({ proved: false });
        expect(consumer.held()).toEqual(['alpha||cs', 'beta||cs']);
        expect(consumer.served('alpha')).toBeUndefined();
        expect(consumer.served('beta')).toBeUndefined();

        // The owner cannot answer: a stored fact this release cannot read stands in for it.
        const broken = randomUUID();
        yield* administrator`insert into content.content_revision
          (tenant_id, id, variant_id, sequence, base_revision_id, document_format_version, document, author_principal_id)
          select tenant_id, ${broken}, variant_id, 2, id, 99, document, author_principal_id
          from content.content_revision where tenant_id = ${tenantId} and id = ${beta.revisionId}`.pipe(Effect.orDie);
        yield* administrator`update content.content_variant set published_revision_id = ${broken}
          where tenant_id = ${tenantId} and id = ${beta.variantId}`.pipe(Effect.orDie);

        expect(yield* consumer.bootstrap()).toEqual({ proved: false });
        expect(consumer.held()).toEqual(['alpha||cs', 'beta||cs']);
        expect(consumer.served('beta')).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R4/R5 removes a withdrawn or unchosen item, the latter from the store only on a completeness proof',
    () =>
      Effect.gen(function* removal() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const alpha = yield* selected(content, 'alpha', 'Alpha');
        yield* selected(content, 'beta', 'Beta');
        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();

        yield* content.withdraw(alpha);
        yield* content.select('UNSET', { expectedVersion: 1, useKey: 'beta' });
        yield* consumer.sync();

        expect(consumer.served('alpha')).toBeUndefined();
        expect(consumer.served('beta')).toBeUndefined();
        expect(consumer.held()).toEqual(['alpha||cs', 'beta||cs']);

        expect(yield* consumer.bootstrap()).toEqual({ proved: true });
        // The withdrawn one is still determined; the removed determination is gone.
        expect(consumer.held()).toEqual(['alpha||cs']);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R4/R5 resumes from its own store after a restart, serving nothing it has not read again',
    () =>
      Effect.gen(function* restart() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const alpha = yield* selected(content, 'alpha', 'Alpha');
        const beta = yield* selected(content, 'beta', 'Beta');
        yield* selected(content, 'gamma', 'Gamma');
        const first = referenceConsumer(content);
        yield* first.bootstrap();
        expect(first.complete()).toBe(true);
        const stored = first.save();

        // Everything happens while the consumer is down, and it gets no signal of it.
        yield* republish(content, alpha, text('Alpha 2'));
        yield* content.withdraw(beta);
        yield* content.select('UNSET', { expectedVersion: 1, useKey: 'gamma' });
        const restarted = referenceConsumer(content, stored);
        expect(restarted.held()).toEqual(['alpha||cs', 'beta||cs', 'gamma||cs']);
        expect(restarted.complete()).toBe(false);
        expect(['alpha', 'beta', 'gamma'].map((useKey) => restarted.served(useKey))).toEqual([
          undefined,
          undefined,
          undefined,
        ]);

        yield* restarted.sync();
        expect(['alpha', 'beta', 'gamma'].map((useKey) => titleOf(restarted.served(useKey)))).toEqual([
          'Alpha 2',
          undefined,
          undefined,
        ]);

        // A traversal cut short stays incomplete across a restart, and deletes nothing.
        yield* restarted.bootstrap({ limit: 1, pages: 1 });
        const halfway = referenceConsumer(content, restarted.save());
        yield* halfway.sync();
        expect(halfway.complete()).toBe(false);
        expect(halfway.held()).toEqual(['alpha||cs', 'beta||cs', 'gamma||cs']);
        expect(yield* halfway.bootstrap()).toEqual({ proved: true });
        expect(halfway.held()).toEqual(['alpha||cs', 'beta||cs']);

        // The permission ends while the consumer is down: the stored copy gives it nothing back.
        yield* content.endStorefrontClient;
        const refused = referenceConsumer(content, stored);
        yield* refused.sync();
        expect(refused.held()).toEqual([]);
        expect(refused.complete()).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R6 reads a page again when a placed block, a linked selection or a host decision changes',
    () =>
      Effect.gen(function* dependencies() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { contentRef, decideHost, publishedVariant, select, withdraw } = content;
        const block = yield* publishedVariant('NAMED_BLOCK', text('Block 1'));
        const target = yield* selected(content, 'terms', 'Terms');
        const other = yield* publishedVariant('PAGE', text('Other terms'));
        const page = yield* publishedVariant(
          'PAGE',
          text(
            'Page',
            paragraph(
              'links',
              linkTo({ contentRef: contentRef(target.contentId), type: 'content', useKey: 'terms' }),
              linkTo(toUrl('https://example.org/more')),
            ),
            place(content, block.variantId),
          ),
        );
        yield* select(page, { useKey: 'about-us' });
        yield* decideHost('example.org', true);
        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();
        const parts = () => {
          const served = consumer.served('about-us');
          const [links, slot] = served?.blocks ?? [];
          const targets = links?.type === 'paragraph' ? links.spans.flatMap(linkTargets) : [];
          return {
            block: slot?.type === 'blockReference' && slot.content.status === 'PUBLISHED' ? slot.content.title : '',
            links: targets.map((linked) => ('usable' in linked ? linked.usable : undefined)),
          };
        };
        expect(parts()).toEqual({ block: 'Block 1', links: [true, true] });

        yield* republish(content, block, text('Block 2'));
        yield* consumer.sync();
        expect(parts().block).toBe('Block 2');
        yield* withdraw(block, 2);
        yield* consumer.sync();
        expect(parts().block).toBe('');
        expect(titleOf(consumer.served('about-us'))).toBe('Page');

        // The linked use now shows another Content: the link is unusable although the page did not change.
        yield* select(other, { expectedVersion: 1, useKey: 'terms' });
        yield* consumer.sync();
        expect(parts().links).toEqual([false, true]);

        // A host decision's own signal is enough to read the page again.
        yield* decideHost('example.org', false);
        const decided = (yield* contentSignals(content)).filter(
          ({ topic }) => topic === 'commerce.content.external-domain-changed.v1',
        );
        for (const signal of decided.slice(-1)) {
          yield* consumer.receive(signal);
        }
        expect(parts().links).toEqual([false, false]);
        yield* decideHost('example.org', true);
        yield* consumer.sync();
        expect(parts().links).toEqual([false, true]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R5/R6 stops serving everything once the permission to read is revoked, whatever signal arrives',
    () =>
      Effect.gen(function* revocation() {
        const content = yield* publishedTenant(makeContentApiRuntime);
        yield* selected(content, 'about-us', 'About');
        yield* selected(content, 'delivery', 'Delivery');
        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();
        const signals = yield* contentSignals(content);

        yield* content.endStorefrontClient;
        yield* consumer.sync();

        expect(consumer.held()).toEqual([]);
        for (const signal of signals) {
          yield* consumer.receive(signal);
        }
        expect(yield* consumer.bootstrap()).toEqual({ proved: false });
        expect(consumer.served('about-us')).toBeUndefined();
        expect(consumer.served('delivery')).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
