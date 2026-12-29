import { ContentHistoryResponseSchema } from '@app/content-contracts/content-history';
import { ContentIdSchema } from '@app/content-contracts/identity';
import { PublishedWordingResponseSchema } from '@app/content-contracts/published-wording';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { PUBLISHED_ANSWER_MAX_BYTES } from '../../src/api/published-documents.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import { BINDING_TOPIC, PUBLICATION_TOPIC } from '../support/publication.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';
import type { Variant } from '../support/published.fixture.ts';
import { contentSignals } from '../support/reference-consumer.ts';

/*
 * Media placements (#1456) over the module's production HTTP assembly with real SpiceDB decisions and native
 * PostgreSQL. This assembly holds no Core Media and no object store, and none of the assets named here was ever
 * issued by Core. So nothing below is evidence that a file exists, can be used or can be downloaded, or of what a
 * Core refusal or outage looks like: it shows only what Content itself stores and answers.
 */

const PreviewSchema = Schema.Struct({ revision: Schema.Struct({ document: Schema.Json }), status: Schema.String });

/** Every member of an answer as sent: a struct would drop a member the contract does not have. */
const AnswerSchema = Schema.Record(Schema.String, Schema.Json);
const AnsweredSchema = Schema.Struct({
  blocks: Schema.Array(Schema.Json),
  dependencies: Schema.Record(Schema.String, Schema.Json),
});

/** What every published page states; anything beside it and the optional members of its text would be new. */
const STATED_MEMBERS = [
  'blocks',
  'catalogVerification',
  'changePosition',
  'contentRef',
  'dependencies',
  'kind',
  'language',
  'matchedTarget',
  'outcome',
  'revisionRef',
  'scope',
  'title',
  'titleSubjects',
  'use',
  'variantRef',
];

const placement = <Words extends object>(blockId: string, assetRef: MediaAssetRef, written: Words) => ({
  assetRef,
  blockId,
  type: 'mediaPlacement' as const,
  ...written,
});

/** One edition of a test article: a chart and the conclusion published beside it. */
const edition = (assetRef: MediaAssetRef, conclusion: string, alt = 'Graf testu') => ({
  blocks: [placement('chart', assetRef, { alt, summary: [words(conclusion)] })],
  title: 'Test termosek',
});

const pickupPhoto = (assetRef: MediaAssetRef) => ({
  blocks: [placement('photo', assetRef, { alt: 'Výdejní místo' })],
  title: 'Odběr',
});

const signalledSchema = Schema.Struct({ revisionId: ContentIdSchema, variantId: ContentIdSchema });

const each = <Value>(count: number, make: (index: number) => Value) =>
  Array.from({ length: count }, (_ignored, index) => make(index));

/**
 * The most products one data block can name, with the longest kind of reference: a table's declared subjects, every
 * column, every row and every link the document may hold, and as many images of it as a document may hold.
 */
const widestData = (tenantId: string) => {
  const category = () => ({
    moduleId: 'commerce.catalog',
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  });
  const linked = () => linkTo({ productCategoryRef: category(), type: 'productCategory' }, 'x');
  const table = {
    blockId: 'data',
    columns: each(12, (index) => ({ header: 'h', key: `column-${index}`, subject: category() })),
    rows: each(100, (index) => ({
      cells: { 'column-0': [linked(), linked()] },
      label: 'l',
      rowId: `row-${index}`,
      subject: category(),
    })),
    subjects: each(50, category),
    type: 'comparisonTable',
  };
  const images = each(20, (index) => ({
    assetRef: { moduleId: 'core.media', resourceId: randomUUID(), resourceType: 'core.media.asset', tenantId },
    blockId: `image-${index}`,
    dataBlockId: 'data',
    type: 'mediaPlacement',
  }));
  return [table, ...images];
};

const mediaTenant = Effect.fnUntraced(function* mediaTenant() {
  const content = yield* publishedTenant(makeContentApiRuntime);
  const { askPublished, editor, read, tenantId } = content;

  /** A well-formed identity of a Core Media asset; Core never issued it. */
  const asset = () => ({
    moduleId: 'core.media' as const,
    resourceId: randomUUID(),
    resourceType: 'core.media.asset' as const,
    tenantId,
  });
  const product = () => ({
    moduleId: 'commerce.catalog' as const,
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  });
  /** The published answer as the storefront client receives it, member for member. */
  const answerOf = <Use>(use: Use) =>
    askPublished({ context: {}, language: 'cs', use }).pipe(
      Effect.flatMap((response) => acceptedBody(AnswerSchema, response)),
      Effect.map((answer) => ({
        ...Schema.decodeUnknownSync(AnsweredSchema)(answer),
        language: answer['language'],
        members: Object.keys(answer).toSorted(),
        outcome: answer['outcome'],
      })),
    );
  const previewed = (variant: Variant, revisionId: string) =>
    read(editor, 'content-revision-preview', { ...variant, revisionId }).pipe(
      Effect.flatMap((response) => acceptedBody(PreviewSchema, response)),
      Effect.map(({ revision }) => revision.document),
    );
  const wording = <Input>(input: Input) =>
    read(editor, 'published-wording', asJson(input)).pipe(
      Effect.flatMap((response) => acceptedBody(PublishedWordingResponseSchema, response)),
    );
  const history = (contentId: string) =>
    read(editor, 'content-history', { contentId }).pipe(
      Effect.flatMap((response) => acceptedBody(ContentHistoryResponseSchema, response)),
    );
  /** The publication and reference signals written so far, as which topic named which revision. */
  const signalled = contentSignals(content).pipe(
    Effect.map((signals) =>
      signals.flatMap(({ payloadJson, topic }) =>
        topic === PUBLICATION_TOPIC || topic === BINDING_TOPIC
          ? [{ ...Schema.decodeUnknownSync(signalledSchema)(payloadJson), payloadJson, topic }]
          : [],
      ),
    ),
  );

  return { ...content, answerOf, asset, history, previewed, product, signalled, wording };
});

const topicsFor = (signals: readonly { readonly revisionId: string; readonly topic: string }[], revisionId: string) =>
  signals.filter((signal) => signal.revisionId === revisionId).map(({ topic }) => topic);

it.layer(nativeServices, { excludeTestServices: true })(
  'Content media placements over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '1456-S01/S03/R7 answers the exact asset with its Czech words and states nothing about the file',
      () =>
        Effect.gen(function* czechChart() {
          const content = yield* mediaTenant();
          const { answerOf, asset, newVariant, product, publish, save, select, set, wording } = content;
          const [thermos, chartAsset, manual] = [product(), asset(), asset()];
          const results = {
            blockId: 'results',
            columns: [{ header: 'Termoska A', key: 'a', subject: thermos }],
            rows: [{ cells: { a: [words('62 °C')] }, label: 'Po 12 hodinách', rowId: 'after-12-hours' }],
            type: 'comparisonTable',
          };
          const chart = placement('chart', chartAsset, {
            alt: 'Graf teploty po dvanácti hodinách',
            caption: [words('Náš test, říjen 2026')],
            dataBlockId: 'results',
            purpose: 'Výsledek testu',
            summary: [words('Termoska A udržela 62 °C.')],
            transcript: [words('Přepis: po dvanácti hodinách 62 °C.')],
          });
          const attachment = placement('manual', manual, { purpose: 'Návod ke stažení' });
          const copy = yield* newVariant('MARKETING_COPY', { subject: asJson(thermos) });
          const revisionId = yield* save(copy, {
            blocks: [{ blockId: 'copy', headline: 'Drží teplo', type: 'marketing' }, results, chart, attachment],
            title: 'Termoska A',
          });
          yield* publish(copy, revisionId);
          yield* select(copy, { subject: asJson(thermos), useKey: 'product-marketing' });

          const answer = yield* answerOf({ subject: thermos, useKey: 'product-marketing' });
          expect(answer).toMatchObject({ language: 'cs', outcome: 'PUBLISHED' });
          // No asset list, address or state stands beside the text either: the subject is the one added member.
          expect(answer.members).toEqual([...STATED_MEMBERS, 'subject'].toSorted());
          // Each placement is exactly what was written, plus the products it is about: no address, version, state,
          // availability or right stands beside the asset, and the chart is about its table's product too.
          expect(answer.blocks.slice(2)).toEqual([
            { ...chart, subjects: [thermos] },
            { ...attachment, subjects: [] },
          ]);
          expect(answer.dependencies).toEqual({
            assetRefs: [chartAsset, manual],
            blockVariantIds: [],
            hostKeys: [],
            linkedTargets: [],
          });
          const { entries } = yield* set({ context: {} });
          expect(entries).toMatchObject([{ dependencies: { assetRefs: [chartAsset, manual] }, outcome: 'PUBLISHED' }]);
          // The words stand beside the file in plain text too, and no file is part of them.
          const stated = yield* wording(copy);
          expect(stated.assetRefs).toEqual([chartAsset, manual]);
          expect(stated.wording).toContain(
            'Graf teploty po dvanácti hodinách\nNáš test, říjen 2026\nTermoska A udržela 62 °C.\nPřepis: po dvanácti hodinách 62 °C.',
          );
          expect(stated.wording).not.toContain(chartAsset.resourceId);
          expect(stated.externalLinkUrls).toEqual([]);
        }),
      120_000,
    );

    suite.effect(
      '1456-S04 takes a decorative image with no invented description',
      () =>
        Effect.gen(function* ornament() {
          const content = yield* mediaTenant();
          const { answerOf, asset, editor, post, publishedVariant, select, wording } = content;
          const decorative = placement('ornament', asset(), { decorative: true });
          const page = yield* publishedVariant('PAGE', {
            blocks: [paragraph('p', words('O nás')), decorative],
            title: 'O nás',
          });
          yield* select(page);

          const answer = yield* answerOf({ useKey: 'about-us' });
          expect(answer.blocks[1]).toEqual({ ...decorative, subjects: [] });
          expect(answer.dependencies['assetRefs']).toEqual([decorative.assetRef]);
          expect(yield* wording(page)).toMatchObject({ assetRefs: [decorative.assetRef], wording: 'O nás\n\nO nás' });

          // A decorative image's empty alternative is the mark itself: a text beside it, empty or not, is refused.
          const { contentId, revisionId: expectedHeadRevisionId, variantId } = page;
          const described = yield* Effect.forEach(
            ['Ozdoba', ''],
            (alt) => {
              const document = { blocks: [{ ...decorative, alt }], title: 'O nás' };
              return post(editor, 'save-revision', asJson({ contentId, document, expectedHeadRevisionId, variantId }));
            },
            { concurrency: 1 },
          );
          expect(described.map(({ status }) => status)).toEqual([400, 400]);
        }),
      120_000,
    );

    suite.effect(
      '1456-S05/S10/E01/R3 places new bytes as another asset in a new revision, and history keeps the old pair',
      () =>
        Effect.gen(function* replacement() {
          const content = yield* mediaTenant();
          const { answerOf, asset, changes, history, previewed, publish, publishedVariant, save, select } = content;
          const { signalled, withdraw, wording } = content;
          const [first, second] = [asset(), asset()];
          const original = edition(first, 'Vydání 2025: vyhrála A.');
          const page = yield* publishedVariant('ARTICLE', original);
          yield* select(page);
          const published = yield* answerOf({ useKey: 'about-us' });
          const { changePosition } = yield* wording(page);
          const before = yield* signalled;

          const replaced = edition(second, 'Vydání 2026: vyhrála B.');
          const next = yield* save(page, replaced, page.revisionId);
          // The draft moves nothing: the published revision stays on the first asset and nothing is announced.
          expect(yield* answerOf({ useKey: 'about-us' })).toEqual(published);
          expect(yield* signalled).toEqual(before);

          yield* publish(page, next, 1);
          const current = yield* answerOf({ useKey: 'about-us' });
          expect(current.blocks).toEqual([{ ...replaced.blocks[0], subjects: [] }]);
          expect(current.dependencies['assetRefs']).toEqual([second]);
          expect(topicsFor(yield* signalled, next).toSorted()).toEqual([PUBLICATION_TOPIC, BINDING_TOPIC]);
          expect((yield* changes({ after: changePosition, context: {} })).changes).toContainEqual(
            expect.objectContaining({ kind: 'REFERENCE_BINDING_CHANGED', revisionId: next, variantId: page.variantId }),
          );

          // New words over the same file change the text, not what it references.
          const reworded = yield* save(page, edition(second, 'Vydání 2026: vyhrála B.', 'Nový popis'), next);
          yield* publish(page, reworded, 2);
          expect(topicsFor(yield* signalled, reworded)).toEqual([PUBLICATION_TOPIC]);
          yield* withdraw(page, 3);
          expect(topicsFor(yield* signalled, reworded).toSorted()).toEqual([
            PUBLICATION_TOPIC,
            PUBLICATION_TOPIC,
            BINDING_TOPIC,
          ]);
          // A signal carries ids and a position: no asset and no words.
          for (const { payloadJson } of yield* signalled) {
            const sent = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(payloadJson);
            expect([first.resourceId, second.resourceId, 'Vydání'].filter((held) => sent.includes(held))).toEqual([]);
          }

          // Nothing was rewritten: each revision still names its own asset beside its own conclusion.
          expect(yield* previewed(page, page.revisionId)).toEqual(original);
          expect(yield* previewed(page, next)).toEqual(replaced);
          const earlier = yield* wording({ ...page, atPosition: changePosition });
          expect(earlier.assetRefs).toEqual([first]);
          expect(earlier.wording).toContain('Vydání 2025: vyhrála A.');
          const { events } = yield* history(page.contentId);
          expect(events.flatMap((event) => (event.type === 'PUBLICATION' ? [event.revisionId] : []))).toEqual([
            page.revisionId,
            next,
            reworded,
            reworded,
          ]);
        }),
      120_000,
    );

    suite.effect(
      '1456-R3 hands a placed block’s new asset to the page that places it, and no other asset for a withdrawn block',
      () =>
        Effect.gen(function* placedBlock() {
          const content = yield* mediaTenant();
          const { answerOf, asset, publish, publishedVariant, save, select, set, signalled, variantRef, withdraw } =
            content;
          const [first, second] = [asset(), asset()];
          const block = yield* publishedVariant('NAMED_BLOCK', pickupPhoto(first));
          const page = yield* publishedVariant('PAGE', {
            blocks: [
              paragraph('p', words('Zboží si můžete vyzvednout.')),
              { blockId: 'pickup', blockVariantRef: variantRef(block.variantId), type: 'blockReference' },
            ],
            title: 'Doprava',
          });
          yield* select(page);

          const next = yield* save(block, pickupPhoto(second), block.revisionId);
          yield* publish(block, next, 1);
          const replaced = yield* answerOf({ useKey: 'about-us' });
          expect(replaced.blocks[1]).toMatchObject({ content: { blocks: [{ assetRef: second }] } });
          expect(replaced.dependencies).toMatchObject({ assetRefs: [second], blockVariantIds: [block.variantId] });
          expect((yield* set({ context: {} })).entries).toMatchObject([{ dependencies: { assetRefs: [second] } }]);
          expect(topicsFor(yield* signalled, next).toSorted()).toEqual([PUBLICATION_TOPIC, BINDING_TOPIC]);

          // The slot goes empty and the page's own text stays: nothing, the older asset least of all, stands in.
          yield* withdraw(block, 2);
          const emptied = yield* answerOf({ useKey: 'about-us' });
          expect(emptied.blocks).toMatchObject([
            { type: 'paragraph' },
            { content: { reason: 'WITHDRAWN', status: 'UNAVAILABLE' } },
          ]);
          expect(emptied.dependencies['assetRefs']).toEqual([]);
        }),
      120_000,
    );

    suite.effect(
      '1456-S08 judges an external link beside an image on its own and attaches no address to the asset',
      () =>
        Effect.gen(function* externalSource() {
          const content = yield* mediaTenant();
          const { answerOf, asset, decideHost, publishedVariant, select } = content;
          const image = placement('photo', asset(), {
            alt: 'Měření',
            caption: [words('Zdroj: '), linkTo(toUrl('https://lab.example/report'), 'laboratoř')],
          });
          const page = yield* publishedVariant('PAGE', { blocks: [image], title: 'Zdroj' });
          yield* select(page);
          yield* decideHost('lab.example', true);

          /** The image as written, with only its caption's link as judged now. */
          const judged = <Target>(target: Target) => ({
            ...image,
            caption: [words('Zdroj: '), { link: { target, text: 'laboratoř' }, type: 'link' }],
            subjects: [],
          });
          const allowed = yield* answerOf({ useKey: 'about-us' });
          expect(allowed.blocks).toEqual([
            judged({ type: 'external', url: 'https://lab.example/report', usable: true }),
          ]);

          yield* decideHost('lab.example', false);
          const disallowed = yield* answerOf({ useKey: 'about-us' });
          expect(disallowed.blocks).toEqual(allowed.blocks);
          expect(allowed.dependencies['assetRefs']).toEqual([image.assetRef]);
          expect(disallowed.dependencies['assetRefs']).toEqual([image.assetRef]);
        }),
      120_000,
    );

    suite.effect(
      'refuses to publish a page whose images of data would answer too much, and still refuses to answer one whose block grew',
      () =>
        Effect.gen(function* widestAnswer() {
          const content = yield* mediaTenant();
          const { askPublished, editor, newVariant, post, publish, publishedVariant, save, select, set, tenantId } =
            content;
          const { variantRef } = content;
          const block = yield* publishedVariant('NAMED_BLOCK', { blocks: widestData(tenantId), title: 'Data' });
          const placing = (named: { readonly variantId: string }, places: number, ...own: readonly object[]) => ({
            blocks: [
              ...each(places, (index) => ({
                blockId: `place-${index}`,
                blockVariantRef: variantRef(named.variantId),
                type: 'blockReference',
              })),
              ...own,
            ],
            title: 'Data',
          });
          /** Saves a page and asks to publish it, whatever the answer. */
          const attempt = Effect.fnUntraced(function* attempt<Document>(document: Document) {
            const variant = yield* newVariant('PAGE');
            const revisionId = yield* save(variant, document);
            const response = yield* post(editor, 'publish-revision', {
              contentId: variant.contentId,
              expectedPublicationVersion: 0,
              revisionId,
              variantId: variant.variantId,
            });
            return { response, variant };
          });
          const ask = (useKey: string) => askPublished({ context: {}, language: 'cs', use: { useKey } });

          const fitting = yield* publishedVariant('PAGE', placing(block, 2));
          yield* select(fitting, { useKey: 'fitting' });
          const answered = yield* ask('fitting');
          expect(answered.status).toBe(200);
          expect(Buffer.byteLength(answered.text)).toBeLessThanOrEqual(PUBLISHED_ANSWER_MAX_BYTES);

          // The widest page the Actions accept is refused when it is published, not answered 422 to every consumer.
          const refusals = [
            yield* attempt(placing(block, 3)),
            yield* attempt(placing(block, 20, ...widestData(tenantId))),
          ];
          for (const { response, variant } of refusals) {
            expect(response.status, response.text).toBe(422);
            expect(response.text).toContain('published_content_too_large');
            expect(Buffer.byteLength(response.text)).toBeLessThan(4096);
            // Nothing was published, so the use shows a selection with nothing to show.
            yield* select(variant, { useKey: `refused-${variant.variantId}` });
          }
          const { entries } = yield* set({ context: {} });
          expect(entries.map(({ outcome }) => outcome).toSorted()).toEqual([
            'PUBLISHED',
            'SELECTED_NOT_PUBLISHED',
            'SELECTED_NOT_PUBLISHED',
          ]);

          // What a block grows into after a page was published is not seen when the page was: the read still refuses.
          const small = yield* publishedVariant('NAMED_BLOCK', { blocks: [], title: 'Small' });
          const growing = yield* publishedVariant('PAGE', placing(small, 3));
          yield* select(growing, { useKey: 'growing' });
          expect((yield* ask('growing')).status).toBe(200);
          const grown = yield* save(small, { blocks: widestData(tenantId), title: 'Data' }, small.revisionId);
          yield* publish(small, grown, 1);
          const refused = yield* ask('growing');
          expect(refused.status).toBe(422);
          expect(Buffer.byteLength(refused.text)).toBeLessThan(4096);
          expect(refused.text).toContain('PublishedContentPolicyProblem');
        }),
      300_000,
    );
  },
);
