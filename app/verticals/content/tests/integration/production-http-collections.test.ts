import type { PublishedBlock } from '@app/content-contracts/published-projection';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import type { ProductSubject } from '@app/content-contracts/subject';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { nativeServices } from '../support/production-http.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';

/*
 * Banners, curated collections and navigation links (#1455) over the module's production HTTP assembly with real
 * SpiceDB decisions and native PostgreSQL. No Catalog or Assortment deployment exists here: Content hands over the
 * order and the product bindings of what the Tenant wrote and decides nothing about who may see a product.
 */

const UNVERIFIED = 'NOT_VERIFIED_BY_CONTENT';

type SubjectType = ProductSubject['resourceType'];

const catalogRef = <Type extends SubjectType>(tenantId: string, resourceType: Type) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: randomUUID(),
  resourceType,
  tenantId,
});
type CatalogRef = ReturnType<typeof catalogRef>;

const toProduct = (productRef: CatalogRef) => ({ productRef, type: 'product' as const });
const item = <Target>(blockId: string, label: string, target: Target) => ({
  blockId,
  label,
  target,
  type: 'collectionItem',
});
const banner = <Target>(headline: string, target: Target, text: string) => ({
  blockId: 'banner',
  headline,
  link: { target, text },
  type: 'banner',
});

const blocksOf = (answer: PublishedContentResponse): readonly PublishedBlock[] =>
  answer.outcome === 'PUBLISHED' ? answer.blocks : [];
const subjectsByBlock = (answer: PublishedContentResponse) =>
  blocksOf(answer).map(({ blockId, subjects }) => [blockId, subjects] as const);
/** Every link target a banner or a collection entry of the answer shows. */
const targetsOf = (answer: PublishedContentResponse) =>
  blocksOf(answer).flatMap((block) => {
    if (block.type === 'collectionItem') {
      return [block.target];
    }
    return block.type === 'banner' && block.link !== undefined ? [block.link.target] : [];
  });

const collectionsTenant = Effect.fnUntraced(function* collectionsTenant() {
  const content = yield* publishedTenant(makeContentApiRuntime);
  const product = () => catalogRef(content.tenantId, 'commerce.catalog.product');
  return { ...content, product };
});

it.layer(nativeServices, { excludeTestServices: true })(
  'banners, collections and navigation links over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '1455-R1/S02 shows a collection only once chosen, in the written order, each entry on its own',
      () =>
        Effect.gen(function* ordered() {
          const content = yield* collectionsTenant();
          const { editor, post, product, publishedVariant, select, shown } = content;
          const [a, b, c] = [product(), product(), product()] as const;
          const document = {
            blocks: [
              item('third', 'Oak shelf', toProduct(c)),
              item('first', 'Pine shelf', toProduct(a)),
              item('second', 'Steel shelf', toProduct(b)),
            ],
            title: 'Workshop shelves',
          };
          const collection = yield* publishedVariant('COLLECTION', document);

          // Publishing alone shows nothing: the Tenant chooses it for a use or leaves the use empty.
          expect(yield* shown({ useKey: 'shelves' })).toMatchObject({ outcome: 'NO_SELECTION' });
          yield* select(collection, { useKey: 'shelves' });

          const answer = yield* shown({ useKey: 'shelves' });
          // Written order, not name, id or any other order; no set, bundle or joint selection is stated anywhere.
          expect(blocksOf(answer)).toEqual(
            [
              ['third', 'Oak shelf', c],
              ['first', 'Pine shelf', a],
              ['second', 'Steel shelf', b],
            ].map(([blockId, label, ref]) => ({
              blockId,
              label,
              subjects: [ref],
              target: { productRef: ref, type: 'product', verification: UNVERIFIED },
              type: 'collectionItem',
            })),
          );
          expect(answer).toMatchObject({ catalogVerification: UNVERIFIED, kind: 'COLLECTION', language: 'cs' });
          expect(answer).not.toHaveProperty('subject');

          // A collection's entry is not a block another kind of text may hold, so no page can pose as one.
          const page = yield* content.newVariant('PAGE');
          const refused = yield* post(
            editor,
            'save-revision',
            asJson({ contentId: page.contentId, document, variantId: page.variantId }),
          );
          expect(refused.status, refused.text).toBe(422);
        }),
      120_000,
    );

    suite.effect(
      '1455-R8 answers every requester the same entries in the written order, and takes nothing about a visitor',
      () =>
        Effect.gen(function* sameForEveryone() {
          const content = yield* collectionsTenant();
          const { askPublished, editor, product, publishedVariant, select, storefront } = content;
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: ['c', 'a', 'b'].map((blockId) => item(blockId, blockId, toProduct(product()))),
            title: 'Chosen by hand',
          });
          yield* select(collection, { useKey: 'picks' });
          const asked = { context: {}, language: 'cs', use: { useKey: 'picks' } };

          const asStorefront = yield* askPublished(asked, storefront);
          const asEditor = yield* askPublished(asked, editor);
          const again = yield* askPublished(asked, storefront);

          expect(asStorefront.status, asStorefront.text).toBe(200);
          expect(asStorefront.body).toMatchObject({ blocks: [{ blockId: 'c' }, { blockId: 'a' }, { blockId: 'b' }] });
          expect([asEditor.text, again.text]).toEqual([asStorefront.text, asStorefront.text]);

          // Nothing that would tell one visitor from another is taken, wherever it is put.
          const targeted = [
            { ...asked, visitorId: 'visitor-1' },
            { ...asked, segment: 'wholesale' },
            { ...asked, context: { experiment: 'B' } },
            { ...asked, use: { discountCode: 'SPRING', useKey: 'picks' } },
          ];
          for (const input of targeted) {
            const refused = yield* askPublished(input, storefront);
            expect(refused.status, refused.text).toBe(400);
            expect(refused.text).not.toContain('Chosen by hand');
          }
        }),
      120_000,
    );

    suite.effect(
      '1455-S01/R2 keeps the words of a banner with its typed targets, and owns no address of them',
      () =>
        Effect.gen(function* typedTargets() {
          const content = yield* collectionsTenant();
          const { product, publishedVariant, select, shown, tenantId } = content;
          const productRef = product();
          const variantRef = catalogRef(tenantId, 'commerce.catalog.variant');
          const productCategoryRef = catalogRef(tenantId, 'commerce.catalog.product-category');
          const home = yield* publishedVariant('BANNER', {
            blocks: [
              {
                ...banner('Nová police do dílny', toProduct(productRef), 'Dubová police 80 cm'),
                text: [words('Vydrží i těžké nářadí.')],
              },
            ],
            title: 'Dílna',
          });
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: [
              item('variant', 'Police v šíři 80 cm', { type: 'variant', variantRef }),
              item('category', 'Všechny dílenské police', { productCategoryRef, type: 'productCategory' }),
            ],
            title: 'Police',
          });
          yield* select(home, { useKey: 'home-banner' });
          yield* select(collection, { useKey: 'shelves' });

          const answer = yield* shown({ useKey: 'home-banner' });
          expect(answer).toMatchObject({ kind: 'BANNER', language: 'cs' });
          // The product's identity and the Tenant's words: no URL, route, classification, price or visibility.
          expect(blocksOf(answer)).toEqual([
            {
              blockId: 'banner',
              headline: 'Nová police do dílny',
              link: {
                target: { productRef, type: 'product', verification: UNVERIFIED },
                text: 'Dubová police 80 cm',
              },
              subjects: [productRef],
              text: [words('Vydrží i těžké nářadí.')],
              type: 'banner',
            },
          ]);
          const entries = yield* shown({ useKey: 'shelves' });
          expect(targetsOf(entries)).toEqual([
            { type: 'variant', variantRef, verification: UNVERIFIED },
            { productCategoryRef, type: 'productCategory', verification: UNVERIFIED },
          ]);
          expect(subjectsByBlock(entries)).toEqual([
            ['variant', [variantRef]],
            ['category', [productCategoryRef]],
          ]);
        }),
      120_000,
    );

    suite.effect(
      '1455-R5/E02 offers a link to a guide only while its own use shows it, from the next read on',
      () =>
        Effect.gen(function* internalLinks() {
          const content = yield* collectionsTenant();
          const { contentRef, publish, publishedVariant, select, shown, withdraw } = content;
          const guide = yield* publishedVariant('ARTICLE', {
            blocks: [paragraph('p', words('Oil it.'))],
            title: 'Care',
          });
          const other = yield* publishedVariant('ARTICLE', { blocks: [paragraph('p', words('Wax.'))], title: 'Wax' });
          yield* select(guide, { useKey: 'care-guide' });
          const toGuide = { contentRef: contentRef(guide.contentId), type: 'content', useKey: 'care-guide' };
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: [item('guide', 'How to care for oak', toGuide)],
            title: 'Guides',
          });
          const home = yield* publishedVariant('BANNER', {
            blocks: [banner('Care', toGuide, 'How to care for oak')],
            title: 'Care',
          });
          yield* select(collection, { useKey: 'guides' });
          yield* select(home, { useKey: 'home-banner' });
          const both = Effect.all([shown({ useKey: 'guides' }), shown({ useKey: 'home-banner' })]);
          const targetsAndWords = both.pipe(
            Effect.map((answers) => ({
              targets: answers.flatMap(targetsOf),
              // The words of the link stay whether it can be followed or not.
              words: answers.flatMap(blocksOf).map((block) => {
                if (block.type === 'collectionItem') {
                  return block.label;
                }
                return block.type === 'banner' ? block.link?.text : undefined;
              }),
            })),
          );
          const linkWords = ['How to care for oak', 'How to care for oak'];
          const offered = { ...toGuide, usable: true };
          const revisions = yield* both.pipe(
            Effect.map((answers) =>
              answers.map((answer) => (answer.outcome === 'PUBLISHED' ? answer.revisionRef.resourceId : '')),
            ),
          );
          expect(yield* targetsAndWords).toEqual({ targets: [offered, offered], words: linkWords });

          // Withdrawn: not offered from the next read, no other text in its place, nothing rewritten.
          yield* withdraw(guide);
          const withdrawn = { reason: 'SELECTED_WITHDRAWN', type: 'content', usable: false };
          expect(yield* targetsAndWords).toEqual({ targets: [withdrawn, withdrawn], words: linkWords });
          yield* publish(guide, guide.revisionId, 2);
          expect(yield* targetsAndWords).toEqual({ targets: [offered, offered], words: linkWords });

          // The use now shows another guide: the link keeps naming the one it was written for.
          yield* select(other, { expectedVersion: 1, useKey: 'care-guide' });
          const replaced = { reason: 'NO_SELECTION', type: 'content', usable: false };
          expect(yield* targetsAndWords).toEqual({ targets: [replaced, replaced], words: linkWords });
          yield* select('NONE', { expectedVersion: 2, useKey: 'care-guide' });
          expect(yield* targetsAndWords).toEqual({ targets: [replaced, replaced], words: linkWords });
          yield* select(guide, { expectedVersion: 3, useKey: 'care-guide' });
          const after = yield* both;
          expect(after.flatMap(targetsOf)).toEqual([offered, offered]);
          expect(after.map((answer) => (answer.outcome === 'PUBLISHED' ? answer.revisionRef.resourceId : ''))).toEqual(
            revisions,
          );
        }),
      120_000,
    );

    suite.effect(
      '1455-R5/E02 offers no link to a guide never published or published in another language only, until it is',
      () =>
        Effect.gen(function* unpublishedTargets() {
          const content = yield* collectionsTenant();
          const { contentRef, newVariant, publish, publishedVariant, save, select, shown } = content;
          const guideText = { blocks: [paragraph('p', words('Oil it.'))], title: 'Care' };
          const draft = yield* newVariant('ARTICLE');
          const draftRevisionId = yield* save(draft, guideText);
          yield* select(draft, { useKey: 'oil-guide' });
          const german = yield* publishedVariant('ARTICLE', guideText, { language: 'de' });
          yield* select(german, { language: 'de', useKey: 'wax-guide' });
          const toGuide = (contentId: string, useKey: string) => ({
            contentRef: contentRef(contentId),
            type: 'content' as const,
            useKey,
          });
          const toDraft = toGuide(draft.contentId, 'oil-guide');
          const toGerman = toGuide(german.contentId, 'wax-guide');
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: [item('oil', 'Oiling oak', toDraft), item('wax', 'Waxing oak', toGerman)],
            title: 'Guides',
          });
          yield* select(collection, { useKey: 'guides' });
          const targets = shown({ useKey: 'guides' }).pipe(Effect.map(targetsOf));

          expect(yield* targets).toEqual([
            { reason: 'SELECTED_NOT_PUBLISHED', type: 'content', usable: false },
            { reason: 'LANGUAGE_MISSING', type: 'content', usable: false },
          ]);

          // Each is offered from the next read once its own use shows it in the asked language.
          yield* publish(draft, draftRevisionId);
          const czech = yield* publishedVariant('ARTICLE', guideText, { contentId: german.contentId });
          yield* select(czech, { useKey: 'wax-guide' });
          expect(yield* targets).toEqual([
            { ...toDraft, usable: true },
            { ...toGerman, usable: true },
          ]);
        }),
      120_000,
    );

    suite.effect(
      '1455-R5 judges a content link for the Channel that reads, never by what the Tenant context shows',
      () =>
        Effect.gen(function* channelLinks() {
          const content = yield* collectionsTenant();
          const { contentRef, editor, published, publishedVariant, select, shown } = content;
          const channel = { channel: 'B2C', kind: 'CHANNEL' } as const;
          const guide = yield* publishedVariant('ARTICLE', {
            blocks: [paragraph('p', words('Oil it.'))],
            title: 'Care',
          });
          yield* select(guide, { useKey: 'care-guide' });
          const toGuide = { contentRef: contentRef(guide.contentId), type: 'content', useKey: 'care-guide' };
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: [item('guide', 'How to care for oak', toGuide)],
            title: 'Guides',
          });
          yield* select(collection, { useKey: 'guides' });
          yield* select(collection, { target: channel, useKey: 'guides' });
          const asked = { context: { channel: 'B2C' }, language: 'cs', use: { useKey: 'guides' } };
          const inChannel = published(asked, editor).pipe(Effect.map(targetsOf));
          const inTenant = shown({ useKey: 'guides' }).pipe(Effect.map(targetsOf));
          const offered = { ...toGuide, usable: true };
          const refused = { reason: 'NO_SELECTION', type: 'content', usable: false };

          // Chosen for the Tenant context only: nothing falls back to it for the Channel.
          expect(yield* inTenant).toEqual([offered]);
          expect(yield* inChannel).toEqual([refused]);

          yield* select(guide, { target: channel, useKey: 'care-guide' });
          expect(yield* inChannel).toEqual([offered]);
          yield* select('NONE', { expectedVersion: 1, useKey: 'care-guide' });
          expect(yield* inTenant).toEqual([refused]);
          expect(yield* inChannel).toEqual([offered]);
        }),
      120_000,
    );

    suite.effect(
      '1455-E01/R6/R7 hands over which product every part of a two-product comparison is about, and filters nothing',
      () =>
        Effect.gen(function* disclosure() {
          const content = yield* collectionsTenant();
          const { product, publishedVariant, select, shown, tenantId } = content;
          const [a, b] = [product(), product()] as const;
          const asset = {
            moduleId: 'core.media',
            resourceId: randomUUID(),
            resourceType: 'core.media.asset',
            tenantId,
          };
          const maker = 'https://maker.example/b';
          const named = yield* publishedVariant('NAMED_BLOCK', {
            blocks: [paragraph('p', words('Assembly takes ten minutes.'))],
            title: 'Assembly',
          });
          const page = yield* publishedVariant('PAGE', {
            blocks: [
              paragraph('intro', words('How to choose a workshop shelf.')),
              {
                blockId: 'by-column',
                columns: [
                  { header: 'Shelf A', key: 'a', subject: a },
                  { header: 'Shelf B', key: 'b', subject: b },
                ],
                rows: [{ cells: { a: [words('80')], b: [words('90')] }, label: 'Width', rowId: 'width', unit: 'cm' }],
                type: 'comparisonTable',
              },
              {
                blockId: 'by-row',
                columns: [{ header: 'Verdict', key: 'verdict' }],
                rows: [
                  // Row A also links B, so the row cannot be shown to someone who may not see B.
                  {
                    cells: { verdict: [words('Better than '), linkTo(toProduct(b))] },
                    label: 'A',
                    rowId: 'a',
                    subject: a,
                  },
                  { cells: { verdict: [words('Cheaper to ship')] }, label: 'B', rowId: 'b', subject: b },
                ],
                type: 'comparisonTable',
              },
              { ...paragraph('about-b', words('B takes 60 kg per shelf.')), subjects: [b] },
              paragraph('both', linkTo(toProduct(a), 'A'), words(' or '), linkTo(toProduct(b), 'B')),
              { alt: 'Shelf B loaded', assetRef: asset, blockId: 'photo', subjects: [b], type: 'mediaPlacement' },
              {
                blockId: 'assembly',
                blockVariantRef: content.variantRef(named.variantId),
                subjects: [a],
                type: 'blockReference',
              },
            ],
            seo: {
              entries: [
                { field: 'title', text: 'Workshop shelves compared' },
                { field: 'description', subjects: [b], text: 'Shelf B for heavy tools.' },
              ],
            },
            title: 'A or B',
            titleSubjects: [a, b],
          });
          const home = yield* publishedVariant('BANNER', {
            blocks: [
              { ...banner('Shelf B is here', toProduct(b), 'See shelf B'), text: [linkTo(toUrl(maker), 'maker')] },
            ],
            title: 'Shelf B',
          });
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: [
              paragraph('lead', words('Our picks for the workshop.')),
              item('b', 'Shelf B', toProduct(b)),
              item('a', 'Shelf A', toProduct(a)),
            ],
            title: 'Picks',
          });
          yield* select(page, { useKey: 'comparison' });
          yield* select(home, { useKey: 'home-banner' });
          yield* select(collection, { useKey: 'shelves' });

          const compared = yield* shown({ useKey: 'comparison' });
          expect(subjectsByBlock(compared)).toEqual([
            ['intro', []],
            // Its columns can be withheld one by one, so the table itself is about no product.
            ['by-column', []],
            ['by-row', []],
            ['about-b', [b]],
            ['both', [a, b]],
            ['photo', [b]],
            ['assembly', [a]],
          ]);
          const [, byColumn, byRow] = blocksOf(compared);
          expect(
            byColumn?.type === 'comparisonTable' &&
              byColumn.columns.map(({ subject, subjects }) => [subject, subjects]),
          ).toEqual([
            [a, [a]],
            [b, [b]],
          ]);
          expect(
            byRow?.type === 'comparisonTable' && byRow.rows.map(({ subject, subjects }) => [subject, subjects]),
          ).toEqual([
            [a, [a, b]],
            [b, [b]],
          ]);
          expect(compared).toMatchObject({
            seo: { entries: [{ subjects: [] }, { subjects: [b] }] },
            titleSubjects: [a, b],
          });

          // Banner words, its link, the words around it and the title are one unit about B.
          const news = yield* shown({ useKey: 'home-banner' });
          expect(subjectsByBlock(news)).toEqual([['banner', [b]]]);
          expect(news).toMatchObject({ title: 'Shelf B', titleSubjects: [b] });
          // The collection keeps its written order and its independent lead: nothing is left out or moved for anyone.
          const picks = yield* shown({ useKey: 'shelves' });
          expect(subjectsByBlock(picks)).toEqual([
            ['lead', []],
            ['b', [b]],
            ['a', [a]],
          ]);
          expect(yield* shown({ useKey: 'shelves' })).toEqual(picks);
        }),
      120_000,
    );
  },
);
