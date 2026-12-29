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
import { nativeServices, relayedClient } from '../support/production-http.fixture.ts';
import { publicMedia } from '../support/public-media.fixture.ts';
import type { ContentResponse } from '../support/production-http.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';
import type { PublishedTenant } from '../support/published.fixture.ts';

/*
 * The published read of #1460 over the module's production HTTP assembly with real SpiceDB decisions and native
 * PostgreSQL, asked by the storefront client and by staff. Storefront Registry is not called: its production adapter
 * confirms nothing, so a Storefront context is only proved to answer unavailable.
 */

const statusOf = ({ status }: ContentResponse) => status;
const problemOf = ({ body, status }: ContentResponse) => ({ body, status });
const answers = <Failure, Requirements>(responses: readonly Effect.Effect<ContentResponse, Failure, Requirements>[]) =>
  Effect.all(responses, { concurrency: 1 });

const text = (title: string, ...blocks: readonly object[]) => ({
  blocks: blocks.length === 0 ? [paragraph('p', words(title))] : blocks,
  title,
});

/** A page whose own placement and the one inside its named block carry `publicId`, and the ungranted one none. */
const markedPage = (publicId: string) => ({
  blocks: [{ publicId }, {}, { content: { blocks: [{ publicId }] } }],
  mediaPublicUse: 'ANSWERED',
  outcome: 'PUBLISHED',
});
const expectNoPublicId = <Answer>(answer: Answer) => expect(JSON.stringify(answer)).not.toContain('publicId');

const place = (content: PublishedTenant, blockId: string, variantId: string) => ({
  blockId,
  blockVariantRef: content.variantRef(variantId),
  type: 'blockReference',
});

const productRef = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});

/** An article whose author, test and table all say which edition they are. */
const article = (edition: string) => ({
  attribution: { author: `${edition} author`, method: `${edition} method` },
  blocks: [
    { blockId: 'test', findings: [words(`${edition} findings`)], type: 'testResult' },
    {
      blockId: 'table',
      columns: [{ header: `${edition} header`, key: 'k' }],
      rows: [{ cells: { k: [words(`${edition} cell`)] }, label: `${edition} row`, rowId: 'r' }],
      type: 'comparisonTable',
    },
  ],
  title: `${edition} title`,
});

const asked = (useKey: string, language = 'cs') => ({ context: {}, language, use: { useKey } });

/** A page whose heading and title say the same. */
const headed = (heading: string) => ({
  blocks: [{ blockId: 'h', level: 2, text: heading, type: 'heading' }],
  title: heading,
});

it.layer(nativeServices, { excludeTestServices: true })(
  'the published read over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '1460-S01/1450-S03 shows no variant while the Tenant chose none, to the storefront client and to staff',
      () =>
        Effect.gen(function* nothingChosen() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { editor, published, publishedVariant, select, shown } = content;
          const common = yield* publishedVariant('PAGE', text('Common'));
          for (const scope of [
            { channel: 'B2C', kind: 'CHANNEL' },
            { channel: 'B2B', kind: 'CHANNEL' },
          ] as const) {
            yield* publishedVariant('PAGE', text('Channel'), { contentId: common.contentId, scope });
          }

          expect(yield* shown()).toMatchObject({ outcome: 'NO_SELECTION' });
          expect(yield* published(asked('about-us'), editor)).toMatchObject({ outcome: 'NO_SELECTION' });
          // Deciding for none is the same reported absence, and it is no error.
          yield* select('NONE');
          const response = yield* shown();
          expect(Object.keys(response).toSorted()).toEqual(['changePosition', 'outcome']);
          expect(response.outcome).toBe('NO_SELECTION');
        }),
      120_000,
    );

    suite.effect(
      '1460-S02/S11 answers author, test and table of the published revision only, never of a draft or a note',
      () =>
        Effect.gen(function* oneRevision() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { askPublished, newVariant, publish, save, select, shown, variantRef } = content;
          const variant = yield* newVariant('ARTICLE');
          const first = yield* save(variant, article('First'), undefined, 'PRIVATE NOTE one');
          const second = yield* save(variant, article('Second'), first, 'PRIVATE NOTE two');
          yield* publish(variant, second);
          yield* select(variant);
          const third = yield* save(variant, article('Draft'), second, 'PRIVATE NOTE three');

          const response = yield* askPublished(asked('about-us'));
          const answer = yield* shown();

          expect(answer).toMatchObject({
            attribution: { author: 'Second author', method: 'Second method' },
            blocks: [
              { findings: [words('Second findings')] },
              { columns: [{ header: 'Second header' }], rows: [{ cells: { k: [words('Second cell')] } }] },
            ],
            contentRef: content.contentRef(variant.contentId),
            kind: 'ARTICLE',
            language: 'cs',
            matchedTarget: { kind: 'TENANT' },
            outcome: 'PUBLISHED',
            revisionRef: { resourceId: second },
            scope: { kind: 'TENANT' },
            title: 'Second title',
            use: { useKey: 'about-us' },
            variantRef: variantRef(variant.variantId),
          });
          // No draft, note, author principal or approval fact is anywhere in the answer.
          for (const absent of ['Draft', 'PRIVATE NOTE', 'editorialNote', 'principal', third, first]) {
            expect(response.text).not.toContain(absent);
          }
        }),
      120_000,
    );

    suite.effect(
      '1448-S01 keeps the identity of a page whose heading changed, and gives the page no address',
      () =>
        Effect.gen(function* changedHeading() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { publish, publishedVariant, save, select, shown } = content;
          const page = yield* publishedVariant('PAGE', headed('O nás'));
          yield* select(page);
          const before = yield* shown();

          const renamed = yield* save(page, headed('Kdo jsme'), page.revisionId);
          yield* publish(page, renamed, 1);
          const after = yield* shown();

          expect(after).toMatchObject({
            blocks: [{ text: 'Kdo jsme' }],
            contentRef: content.contentRef(page.contentId),
            revisionRef: { resourceId: renamed },
            title: 'Kdo jsme',
            use: { useKey: 'about-us' },
            variantRef: content.variantRef(page.variantId),
          });
          expect(before).toMatchObject({ contentRef: content.contentRef(page.contentId), title: 'O nás' });
          // The same members before and after, and none of them an address of the page.
          expect(Object.keys(after).toSorted()).toEqual(Object.keys(before).toSorted());
          expect(
            Object.keys(after).filter((name) => /url|slug|canonical|permalink|path|redirect/iu.test(name)),
          ).toEqual([]);
        }),
      120_000,
    );

    suite.effect(
      '2293 states public ids only when asked, on every place of a published image, and none after revocation',
      () =>
        Effect.gen(function* publicUse() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { published, publishedVariant, select, shown, tenantId } = content;
          const media = yield* publicMedia(content.administrator, tenantId);
          const [image, ungranted] = [yield* media.readyImage(), yield* media.readyImage()];
          const placed = (blockId: string, assetRef: typeof image) => ({ assetRef, blockId, type: 'mediaPlacement' });
          const named = yield* publishedVariant('NAMED_BLOCK', text('Shared', placed('inner', image)));
          const page = yield* publishedVariant(
            'PAGE',
            text('Page', placed('photo', image), placed('other', ungranted), place(content, 'slot', named.variantId)),
          );
          yield* select(page);
          const asking = (storefrontApplicationId?: string) =>
            published({
              ...asked('about-us'),
              mediaPublicUse: storefrontApplicationId === undefined ? {} : { storefrontApplicationId },
            });
          const before = yield* asking();
          expect(before).toMatchObject({ mediaPublicUse: 'ANSWERED', outcome: 'PUBLISHED' });
          expectNoPublicId(before);

          const everyone = yield* media.grant(image);
          const unasked = yield* shown();
          expectNoPublicId(unasked);
          expect(unasked).not.toHaveProperty('mediaPublicUse');
          const answer = yield* asking();
          expect(answer).toMatchObject(markedPage(everyone));
          expect(JSON.stringify(answer).match(/"publicId"/gu)).toHaveLength(2);

          // An application with its own grant is answered that one, any other the grant for every application.
          const application = randomUUID();
          const own = yield* media.grant(image, application);
          expect(yield* asking(application)).toMatchObject(markedPage(own));
          expect(yield* asking(randomUUID())).toMatchObject(markedPage(everyone));

          yield* media.revokeAll(image);
          const after = yield* asking(application);
          expect(after).toMatchObject({ mediaPublicUse: 'ANSWERED', outcome: 'PUBLISHED' });
          expectNoPublicId(after);
        }),
      120_000,
    );

    suite.effect(
      '1460-S03 reports each absence as its own outcome and never stands another text in',
      () =>
        Effect.gen(function* outcomes() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { contentRef, newVariant, published, publishedVariant, save, select, shown, withdraw } = content;
          const czech = yield* publishedVariant('PAGE', text('Česky'));
          yield* select(czech);
          const expecting = (language: string, contentId: string, useKey = 'about-us') =>
            published({ ...asked(useKey, language), expectedContentRef: contentRef(contentId) });

          // German is missing only once the caller names the Content it means.
          expect(yield* shown({ language: 'de' })).toMatchObject({ outcome: 'NO_SELECTION' });
          expect(yield* expecting('de', czech.contentId)).toMatchObject({ outcome: 'LANGUAGE_MISSING' });
          // A draft in German reveals nothing: only a publication that happened counts.
          const german = yield* newVariant('PAGE', { contentId: czech.contentId, language: 'de' });
          yield* save(german, text('Entwurf'));
          expect(yield* expecting('de', czech.contentId)).toMatchObject({ outcome: 'LANGUAGE_MISSING' });

          yield* select(german, { language: 'de', useKey: 'about-us' });
          expect(yield* expecting('de', czech.contentId)).toMatchObject({
            contentRef: contentRef(czech.contentId),
            outcome: 'SELECTED_NOT_PUBLISHED',
          });
          yield* withdraw(czech);
          expect(yield* shown()).toMatchObject({ outcome: 'SELECTED_WITHDRAWN' });

          const other = yield* publishedVariant('PAGE', text('Other'));
          expect(yield* expecting('cs', other.contentId)).toMatchObject({ outcome: 'NO_SELECTION' });
          expect(yield* expecting('cs', randomUUID())).toMatchObject({ outcome: 'NOT_FOUND' });
          for (const answer of [yield* shown(), yield* expecting('de', czech.contentId)]) {
            expect(answer).not.toHaveProperty('blocks');
            expect(answer).not.toHaveProperty('title');
          }
        }),
      120_000,
    );

    suite.effect(
      '1460-S03 counts a missing language only among publications written for a scope that fits the context',
      () =>
        Effect.gen(function* fittingLanguages() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { changes, contentRef, editor, published, publishedVariant, select, shown } = content;
          const business = { channel: 'B2B', kind: 'CHANNEL' } as const;
          const hidden = yield* publishedVariant('PAGE', text('Nur fuer Firmen'), { language: 'de', scope: business });
          const page = yield* publishedVariant(
            'PAGE',
            text(
              'Linking',
              paragraph('p', linkTo({ contentRef: contentRef(hidden.contentId), type: 'content', useKey: 'offer' })),
            ),
          );
          yield* select(page);
          const expecting = (
            language: string,
            context: { readonly channel?: string } = {},
            principal = content.storefront,
          ) =>
            published(
              { ...asked('offer', language), context, expectedContentRef: contentRef(hidden.contentId) },
              principal,
            ).pipe(Effect.map(({ outcome }) => outcome));
          const linkReason = shown().pipe(
            Effect.map((answer) => (answer.outcome === 'PUBLISHED' ? answer.blocks : [])),
          );
          const tenantAnswers = Effect.all([expecting('de'), expecting('fr'), expecting('cs')], { concurrency: 1 });

          // The Tenant context learns nothing about a publication no Tenant reader could be shown: not by the language
          // asked, not by a link that names the Content.
          expect(yield* tenantAnswers).toEqual(['NO_SELECTION', 'NO_SELECTION', 'NO_SELECTION']);
          expect(yield* linkReason).toMatchObject([
            { spans: [{ link: { target: { reason: 'NO_SELECTION', usable: false } } }] },
          ]);
          // The context the publication was written for does; another channel does not.
          expect(yield* expecting('fr', { channel: 'B2B' }, editor)).toBe('LANGUAGE_MISSING');
          expect(yield* expecting('fr', { channel: 'B2C' }, editor)).toBe('NO_SELECTION');

          // So no answer moves without a change the same context is told of.
          const { nextPosition } = yield* changes({ after: 0, context: {} });
          yield* publishedVariant('PAGE', text('Verbraucher'), {
            contentId: hidden.contentId,
            language: 'de',
            scope: { channel: 'B2C', kind: 'CHANNEL' },
          });
          expect((yield* changes({ after: nextPosition, context: {} })).changes).toEqual([]);
          expect(yield* tenantAnswers).toEqual(['NO_SELECTION', 'NO_SELECTION', 'NO_SELECTION']);

          const forEveryone = yield* publishedVariant('PAGE', text('Pro vsechny'), { contentId: hidden.contentId });
          expect((yield* changes({ after: nextPosition, context: {} })).changes).toContainEqual(
            expect.objectContaining({ kind: 'PUBLICATION_CHANGED', variantId: forEveryone.variantId }),
          );
          expect(yield* tenantAnswers).toEqual(['LANGUAGE_MISSING', 'LANGUAGE_MISSING', 'NO_SELECTION']);
          expect(yield* linkReason).toMatchObject([{ spans: [{ link: { target: { reason: 'NO_SELECTION' } } }] }]);
        }),
      120_000,
    );

    suite.effect(
      '1460-R3 reads only the exact stated context, admits the storefront client to the Tenant context alone',
      () =>
        Effect.gen(function* contexts() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { askChanges, askPublished, askSet, editor, published, publishedVariant, select } = content;
          const channel = { channel: 'B2C', kind: 'CHANNEL' } as const;
          const forChannel = yield* publishedVariant('PAGE', text('Channel text'), { scope: channel });
          yield* select(forChannel, { target: channel });
          const inChannel = { ...asked('about-us'), context: { channel: 'B2C' } };

          expect(yield* published(inChannel, editor)).toMatchObject({
            matchedTarget: channel,
            outcome: 'PUBLISHED',
            scope: channel,
          });
          // No target covers another: the Tenant context and the other channel have no selection.
          expect(yield* published(asked('about-us'), editor)).toMatchObject({ outcome: 'NO_SELECTION' });
          expect(yield* published({ ...inChannel, context: { channel: 'B2B' } }, editor)).toMatchObject({
            outcome: 'NO_SELECTION',
          });

          // The client's refusal says nothing about what exists: every context beyond the Tenant's answers alike.
          const missing = { ...asked('no-such-use'), context: { channel: 'B2B' } };
          const refused = yield* answers([
            askPublished(inChannel),
            askPublished(missing),
            askPublished({ ...inChannel, context: { channel: 'B2C', storefrontAppId: 'shop-cz' } }),
            askSet({ context: { channel: 'B2C' } }),
            askChanges({ after: 0, context: { channel: 'B2C' } }),
          ]);
          expect(refused.map(statusOf)).toEqual([403, 403, 403, 403, 403]);
          const [existing, absent] = refused;
          expect(existing === undefined ? undefined : problemOf(existing)).toEqual(
            absent === undefined ? null : problemOf(absent),
          );
          expect(refused.filter(({ text: body }) => body.includes('Channel text'))).toEqual([]);

          // No Storefront can be confirmed, which is a retryable failure and no empty answer.
          const storefront = { channel: 'B2C', storefrontAppId: 'shop-cz' };
          const unverified = yield* answers([
            askPublished({ ...asked('about-us'), context: storefront }, editor),
            askSet({ context: storefront }, editor),
            askChanges({ after: 0, context: storefront }, editor),
          ]);
          expect(unverified.map(statusOf)).toEqual([503, 503, 503]);
          expect(unverified.map(({ body }) => body)).toEqual(
            unverified.map(() => expect.objectContaining({ retryable: true })),
          );

          // A reference of another Tenant is refused before anything is looked up, and unknown members are not read.
          const foreign = productRef(randomUUID(), randomUUID());
          const hostile = yield* answers([
            askPublished({ ...asked('about-us'), use: { subject: foreign, useKey: 'about-us' } }),
            askPublished({
              ...asked('about-us'),
              expectedContentRef: { ...content.contentRef(forChannel.contentId), tenantId: randomUUID() },
            }),
            askPublished({ ...asked('about-us'), hostname: 'shop.example' }),
            askPublished({ ...asked('about-us'), context: { storefrontAppId: 'shop-cz' } }),
          ]);
          expect(hostile.map(statusOf)).toEqual([422, 422, 400, 400]);
        }),
      120_000,
    );

    suite.effect(
      '1460-R2 reveals nothing of another Tenant, not even that a Content of it exists',
      () =>
        Effect.gen(function* tenants() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { anotherTenant, makeWorkload, published, publishedVariant, read, select } = content;
          const page = yield* publishedVariant('PAGE', text('Ours only'));
          yield* select(page);
          const foreign = yield* anotherTenant;
          yield* makeWorkload(foreign.reader, 'commerce.storefront-client');
          const theirs = <Input>(name: string, input: Input) =>
            read(relayedClient(foreign.reader), name, asJson(input));
          const foreignRef = (resourceId: string) => ({
            ...content.contentRef(resourceId),
            tenantId: foreign.tenantId,
          });

          const responses = yield* answers([
            theirs('published-content', asked('about-us')),
            theirs('published-content', { ...asked('about-us'), expectedContentRef: foreignRef(page.contentId) }),
            theirs('published-content', { ...asked('about-us'), expectedContentRef: foreignRef(randomUUID()) }),
            theirs('published-content-set', { context: {} }),
            theirs('content-changes', { after: 0, context: {} }),
          ]);

          expect(responses.map(({ body }) => body)).toEqual([
            { changePosition: 0, outcome: 'NO_SELECTION' },
            { changePosition: 0, outcome: 'NOT_FOUND' },
            { changePosition: 0, outcome: 'NOT_FOUND' },
            expect.objectContaining({ changePosition: 0, entries: [] }),
            { changes: [], complete: true, nextPosition: 0 },
          ]);
          expect(
            yield* published({ ...asked('about-us'), expectedContentRef: content.contentRef(randomUUID()) }),
          ).toMatchObject({ outcome: 'NOT_FOUND' });
        }),
      120_000,
    );

    suite.effect(
      '1460-R8/1451-R6 places named blocks, judges every link now and states its dependencies',
      () =>
        Effect.gen(function* composed() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const {
            askPublished,
            contentRef,
            decideHost,
            newVariant,
            publish,
            publishedVariant,
            save,
            select,
            shown,
            tenantId,
            variantRef,
            withdraw,
          } = content;
          const terms = yield* publishedVariant('PAGE', text('Terms'));
          yield* select(terms, { useKey: 'terms' });
          const hidden = yield* publishedVariant('PAGE', text('Hidden target'));
          const shipping = yield* publishedVariant('NAMED_BLOCK', {
            blocks: [paragraph('inner', words('Shipping '), linkTo(toUrl('https://carrier.example/rates')))],
            title: 'Doprava',
          });
          const gone = yield* publishedVariant('NAMED_BLOCK', text('Gone block'));
          const drafted = yield* newVariant('NAMED_BLOCK');
          yield* save(drafted, text('Unpublished block'));
          const asset = {
            moduleId: 'core.media',
            resourceId: randomUUID(),
            resourceType: 'core.media.asset',
            tenantId,
          };
          const product = productRef(tenantId, randomUUID());
          const linkTarget = (contentId: string, useKey: string) => ({
            contentRef: contentRef(contentId),
            type: 'content',
            useKey,
          });
          const page = yield* publishedVariant('PAGE', {
            blocks: [
              paragraph(
                'links',
                linkTo(linkTarget(terms.contentId, 'terms'), 'terms'),
                linkTo(linkTarget(hidden.contentId, 'nowhere'), 'hidden'),
                linkTo(toUrl('https://example.org/allowed'), 'allowed'),
                linkTo(toUrl('https://refused.example/secret-path'), 'refused'),
                linkTo({ productRef: product, type: 'product' }, 'model'),
              ),
              { alt: 'A scale', assetRef: asset, blockId: 'photo', type: 'mediaPlacement' },
              place(content, 'shipping', shipping.variantId),
              place(content, 'gone', gone.variantId),
            ],
            title: 'Delivery',
          });
          // Placing needs no published text, and a later withdrawal keeps the page.
          const next = yield* save(
            page,
            {
              blocks: [
                paragraph(
                  'links',
                  linkTo(linkTarget(terms.contentId, 'terms'), 'terms'),
                  linkTo(linkTarget(hidden.contentId, 'nowhere'), 'hidden'),
                  linkTo(toUrl('https://example.org/allowed'), 'allowed'),
                  linkTo(toUrl('https://refused.example/secret-path'), 'refused'),
                  linkTo({ productRef: product, type: 'product' }, 'model'),
                ),
                { alt: 'A scale', assetRef: asset, blockId: 'photo', type: 'mediaPlacement' },
                place(content, 'shipping', shipping.variantId),
                place(content, 'gone', gone.variantId),
                place(content, 'drafted', drafted.variantId),
              ],
              title: 'Delivery',
            },
            page.revisionId,
          );
          yield* publish(page, next, 1);
          yield* withdraw(gone);
          yield* decideHost('example.org', true);
          yield* select(page, { useKey: 'delivery' });

          const response = yield* askPublished(asked('delivery'));
          const answer = yield* shown({ useKey: 'delivery' });

          expect(answer).toMatchObject({
            blocks: [
              {
                spans: [
                  { link: { target: { ...linkTarget(terms.contentId, 'terms'), usable: true } } },
                  { link: { target: { reason: 'NO_SELECTION', type: 'content', usable: false } } },
                  { link: { target: { url: 'https://example.org/allowed', usable: true } } },
                  { link: { target: { type: 'external', url: 'https://refused.example/secret-path', usable: true } } },
                  { link: { target: { productRef: product, verification: 'NOT_VERIFIED_BY_CONTENT' } } },
                ],
                subjects: [product],
              },
              // The placement is exactly as stored: no availability, URL or file right is claimed for the asset.
              { alt: 'A scale', assetRef: asset, blockId: 'photo', subjects: [], type: 'mediaPlacement' },
              {
                blockVariantRef: variantRef(shipping.variantId),
                content: { revisionRef: { resourceId: shipping.revisionId }, status: 'PUBLISHED', title: 'Doprava' },
                contentRef: contentRef(shipping.contentId),
              },
              {
                blockVariantRef: variantRef(gone.variantId),
                content: { reason: 'WITHDRAWN', status: 'UNAVAILABLE' },
                contentRef: contentRef(gone.contentId),
              },
              {
                blockVariantRef: variantRef(drafted.variantId),
                content: { reason: 'NOT_PUBLISHED', status: 'UNAVAILABLE' },
                contentRef: contentRef(drafted.contentId),
              },
            ],
            dependencies: {
              assetRefs: [asset],
              blockVariantIds: [shipping.variantId, gone.variantId, drafted.variantId],
              hostKeys: [],
              linkedTargets: [
                { contentId: terms.contentId, subjectKey: '', useKey: 'terms' },
                { contentId: hidden.contentId, subjectKey: '', useKey: 'nowhere' },
              ],
            },
            outcome: 'PUBLISHED',
          });
          expect(response.text).toContain('https://carrier.example/rates');
          for (const absent of ['Unpublished block', 'Gone block']) {
            expect(response.text).not.toContain(absent);
          }

          yield* decideHost('example.org', false);
          yield* decideHost('carrier.example', true);
          const after = yield* askPublished(asked('delivery'));
          expect(after.text).toContain('example.org/allowed');
          expect(after.text).toContain('https://carrier.example/rates');
        }),
      120_000,
    );

    suite.effect(
      '1460-S08/R7 answers a static service page in a composition with no Pricing, Availability, Assortment or Catalog',
      () =>
        Effect.gen(function* standalone() {
          // The mounted composition publishes Content's module contract alone, and no other owner is deployed.
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { askPublished, publishedVariant, select } = content;
          const page = yield* publishedVariant('SERVICE_PAGE', text('Doprava a platba'));
          yield* select(page, { useKey: 'delivery-and-payment' });

          const response = yield* askPublished(asked('delivery-and-payment'));

          expect(response.status, response.text).toBe(200);
          expect(response.body).toMatchObject({ outcome: 'PUBLISHED', title: 'Doprava a platba' });
          for (const claim of ['price', 'availab', 'stock', 'eligib', 'visib', 'purchas', 'download']) {
            expect(response.text.toLowerCase()).not.toContain(claim);
          }
        }),
      120_000,
    );

    suite.effect(
      '1460-S09 states marketing, banner and collection products as references and grants none of them anything',
      () =>
        Effect.gen(function* products() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { publishedVariant, select, shown, tenantId } = content;
          const a = productRef(tenantId, randomUUID());
          const b = productRef(tenantId, randomUUID());
          const subject = productRef(tenantId, randomUUID());
          const link = (product: typeof a) => ({ productRef: product, type: 'product' });
          const marketing = yield* publishedVariant(
            'MARKETING_COPY',
            {
              blocks: [
                { blockId: 'copy', headline: 'Light', subjects: [a], type: 'marketing' },
                {
                  blockId: 'table',
                  columns: [
                    { header: 'Weight', key: 'weight' },
                    { header: 'B', key: 'other', subject: b },
                  ],
                  rows: [{ cells: { weight: [words('1')] }, label: 'A', rowId: 'a', subject: a }],
                  type: 'comparisonTable',
                },
              ],
              seo: { entries: [{ field: 'title', subjects: [b], text: 'Search title' }] },
              title: 'Copy',
              titleSubjects: [a],
            },
            { subject },
          );
          yield* select(marketing, { subject, useKey: 'product-marketing' });
          const banner = yield* publishedVariant('BANNER', {
            blocks: [{ blockId: 'b', headline: 'Winter', link: { target: link(b), text: 'Shop' }, type: 'banner' }],
            title: 'Banner',
          });
          yield* select(banner, { useKey: 'home-banner' });
          const collection = yield* publishedVariant('COLLECTION', {
            blocks: [
              { blockId: 'second', target: link(b), type: 'collectionItem' },
              { blockId: 'first', target: link(a), type: 'collectionItem' },
            ],
            title: 'Picks',
          });
          yield* select(collection, { useKey: 'home-picks' });

          const copy = yield* shown({ subject, useKey: 'product-marketing' });
          expect(copy).toMatchObject({
            blocks: [{ subjects: [a] }, { columns: [{ subjects: [] }, { subjects: [b] }], rows: [{ subjects: [a] }] }],
            outcome: 'PUBLISHED',
            seo: { entries: [{ subjects: [b] }] },
            subject,
            titleSubjects: [a],
            use: { subject, useKey: 'product-marketing' },
          });
          // Without the subject the use is another one, and it has no selection.
          expect(yield* shown({ useKey: 'product-marketing' })).toMatchObject({ outcome: 'NO_SELECTION' });
          expect(yield* shown({ useKey: 'home-banner' })).toMatchObject({
            blocks: [{ link: { target: { productRef: b, verification: 'NOT_VERIFIED_BY_CONTENT' } }, subjects: [b] }],
          });
          expect(yield* shown({ useKey: 'home-picks' })).toMatchObject({
            blocks: [
              { blockId: 'second', subjects: [b], target: { verification: 'NOT_VERIFIED_BY_CONTENT' } },
              { blockId: 'first', subjects: [a] },
            ],
          });
        }),
      120_000,
    );

    suite.effect(
      '1460-S10/1450-S11 an answer that cannot be built is unavailable, never an empty selection',
      () =>
        Effect.gen(function* unreadable() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { administrator, askPublished, askSet, publishedVariant, select, tenantId } = content;
          const page = yield* publishedVariant('PAGE', text('Chosen'));
          yield* select(page);
          // A revision written in a format this release cannot read stands in for a stored fact Content cannot answer.
          const revisionId = randomUUID();
          yield* administrator`insert into content.content_revision
          (tenant_id, id, variant_id, sequence, base_revision_id, document_format_version, document, author_principal_id)
          select tenant_id, ${revisionId}, variant_id, 2, id, 99, document, author_principal_id
          from content.content_revision where tenant_id = ${tenantId} and id = ${page.revisionId}`.pipe(Effect.orDie);
          yield* administrator`update content.content_variant set published_revision_id = ${revisionId}
          where tenant_id = ${tenantId} and id = ${page.variantId}`.pipe(Effect.orDie);

          const failed = yield* answers([askPublished(asked('about-us')), askSet({ context: {} })]);

          expect(failed.map(statusOf)).toEqual([503, 503]);
          for (const { body, text: raw } of failed) {
            expect(body).toMatchObject({ retryable: true });
            expect(raw).not.toContain('NO_SELECTION');
            expect(raw).not.toContain('Chosen');
          }
        }),
      120_000,
    );

    suite.effect(
      '1460-R2 refuses an answer that a placed block grew past its bound, and answers it no partial text',
      () =>
        Effect.gen(function* bounded() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { askPublished, editor, newVariant, post, publish, publishedVariant, save, select } = content;
          const named = yield* publishedVariant('NAMED_BLOCK', { blocks: [paragraph('p0')], title: 'Short' });
          const places = (variantId: string) => ({
            blocks: Array.from({ length: 20 }, (_ignored, index) => place(content, `place-${index}`, variantId)),
            title: 'Placed twenty times',
          });
          const page = yield* publishedVariant('PAGE', places(named.variantId));
          yield* select(page);
          expect((yield* askPublished(asked('about-us'))).status).toBe(200);

          // The block grows after the page was published, so the page is no longer answerable.
          const long = {
            blocks: Array.from({ length: 30 }, (_ignored, index) => paragraph(`p${index}`, words('x'.repeat(10_000)))),
            title: 'Long',
          };
          yield* publish(named, yield* save(named, long, named.revisionId), 1);
          const response = yield* askPublished(asked('about-us'));

          expect(response.status).toBe(422);
          expect(response.text.length).toBeLessThan(1000);
          expect(response.text).not.toContain('xxxx');

          // A page that places the grown block is refused when it is published, not answered 422 afterwards.
          const another = yield* newVariant('PAGE');
          const revisionId = yield* save(another, places(named.variantId));
          const refused = yield* post(editor, 'publish-revision', {
            contentId: another.contentId,
            expectedPublicationVersion: 0,
            revisionId,
            variantId: another.variantId,
          });
          expect(refused.status, refused.text).toBe(422);
          expect(refused.text).toContain('published_content_too_large');
        }),
      120_000,
    );

    suite.effect(
      '1460-R6 stops every published read once the storefront client is revoked',
      () =>
        Effect.gen(function* revoked() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { askChanges, askPublished, askSet, endStorefrontClient, publishedVariant, select } = content;
          const page = yield* publishedVariant('PAGE', text('Once readable'));
          yield* select(page);
          const reads = [
            askPublished(asked('about-us')),
            askSet({ context: {} }),
            askChanges({ after: 0, context: {} }),
          ];
          expect((yield* answers(reads)).map(statusOf)).toEqual([200, 200, 200]);

          yield* endStorefrontClient;

          const refused = yield* answers(reads);
          expect(refused.map(statusOf)).toEqual([403, 403, 403]);
          expect(refused.filter(({ text: body }) => body.includes('Once readable'))).toEqual([]);
        }),
      120_000,
    );
  },
);
